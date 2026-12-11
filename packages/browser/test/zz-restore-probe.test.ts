// Temporary measurement on a scratch branch: where a Chrome launched with session restore stops.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type BrowserContext, chromium } from "patchright-core";
import { readProcTable } from "turno-core/process";
import { afterAll, beforeAll, expect, it } from "vitest";
import { forgetLastSessionTabs, sessionCookieArgs } from "../src/session-cookies.js";
import { chromeEnv } from "../src/settings.js";
import { chromeExecutable, stopSandboxProcesses } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const WORKERS = Number(process.env.PROBE_WORKERS ?? 4);
const CYCLES = Number(process.env.PROBE_CYCLES ?? 12);

const STEP_MS = 25_000;
const say = (line: string) => writeSync(1, `${line}\n`);

const sb = sandbox();
let server: Server;
let url: string;
const requests: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${Math.round(performance.now())} ${req.url}`);
    if (req.url?.startsWith("/sign-in")) res.setHeader("Set-Cookie", "sid=opaque; Path=/; HttpOnly");
    res.end("<title>t</title>ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await stopSandboxProcesses(sb.home).catch(() => {});
  sb.cleanup();
});

function killDir(dir: string): void {
  const table = readProcTable();
  for (const p of table?.values() ?? [])
    if (p.command.includes(dir))
      try {
        process.kill(p.pid);
      } catch {}
}

async function targets(dir: string): Promise<string> {
  try {
    const port = readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0];
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
    const list = (await r.json()) as { type: string; url: string; title: string }[];
    return list.map((t) => `${t.type} ${t.url} "${t.title}"`).join(" | ");
  } catch (err) {
    return `(no target list: ${(err as Error).message})`;
  }
}

function sessionFiles(dir: string): string {
  const s = join(dir, "Default", "Sessions");
  return existsSync(s) ? readdirSync(s).join(",") : "(none)";
}

async function measure() {
  const args = [...sessionCookieArgs({ keepSessionCookies: true }), "--remote-debugging-port=0"];
  const stats = new Map<string, { hangs: number; noPage: number; launches: number; steps: Map<string, number[]>; cookies: Map<string, number>; tabs: Map<string, number> }>();
  for (const a of ["before", "after"]) stats.set(a, { hangs: 0, noPage: 0, launches: 0, steps: new Map(), cookies: new Map(), tabs: new Map() });
  const worker = async (w: number) => {
    for (let c = 0; c < 2 * CYCLES; c++) {
      const name = c % 2 === 0 ? "before" : "after";
      const st = stats.get(name)!;
      const steps = st.steps;
      const dir = join(sb.home, `${name}-${w}-${c}`);
      mkdirSync(dir, { recursive: true });
      const cookies: string[] = [];
      const tabs: number[] = [];
      for (let i = 0; i < 3; i++) {
        if (name === "after") forgetLastSessionTabs(dir, { keepSessionCookies: true });
        const before = sessionFiles(dir);
        let ctx: BrowserContext | undefined;
        let current = "launch";
        let started = performance.now();
        const t0 = performance.now();
        const step = async <T>(s: string, p: () => Promise<T>): Promise<T> => {
          current = s;
          started = performance.now();
          let timer: NodeJS.Timeout | undefined;
          try {
            return await Promise.race([
              p(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`hang:${s}`)), STEP_MS);
              }),
            ]);
          } finally {
            clearTimeout(timer);
            const list = steps.get(s) ?? [];
            list.push(Math.round(performance.now() - started));
            steps.set(s, list);
          }
        };
        try {
          ctx = await step("launch", () =>
            chromium.launchPersistentContext(dir, {
              executablePath: chromeExecutable(),
              headless: true,
              args,
              env: chromeEnv(sb.env),
              timeout: STEP_MS - 1_000,
            }),
          );
          const c2 = ctx;
          tabs.push(c2.pages().length);
          // The product before the fix closed the blank tabs a restore brought back.
          if (name === "before") {
            const pages = c2.pages();
            const blank = pages.filter((p) => p.url() === "about:blank");
            const close = pages.length < 2 ? [] : blank.length === pages.length ? blank.slice(1) : blank;
            for (const p of close) await step("tidy", () => p.close().catch(() => {}));
          }
          cookies.push((await step("cookies", () => c2.cookies(url))).map((k) => k.name).join("+") || "-");
          const page = await step("newPage", () => c2.newPage());
          await step("goto", () => page.goto(`${url}/sign-in`));
          await step("close", () => c2.close());
          st.launches++;
        } catch (err) {
          st.hangs++;
          const list = await targets(dir);
          if (current === "launch" && !/(^| )page /.test(list)) st.noPage++;
          const msg = (err as Error).message
            .split("\n")
            .filter((l) => !l.includes("<launching>"))
            .join("\n");
          const since = requests.filter((r) => Number(r.split(" ")[0]) >= t0).length;
          say(
            `PROBE-HANG ${name} w${w} c${c} launch${i} step=${current} after=${Math.round(performance.now() - started)}ms sessions_before=[${before}] server_requests_since_launch=${since}\nTARGETS ${list}\n${msg}\nPROBE-END`,
          );
          killDir(dir);
          await new Promise((r) => setTimeout(r, 1_000));
          break;
        }
      }
      const shape = cookies.join(",");
      st.cookies.set(shape, (st.cookies.get(shape) ?? 0) + 1);
      const ts = tabs.join(",");
      st.tabs.set(ts, (st.tabs.get(ts) ?? 0) + 1);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, (_, w) => worker(w)));
  for (const [name, st] of stats) {
    const summary = [...st.steps].map(([s2, l]) => {
      const sorted = [...l].sort((a, b) => a - b);
      return `${s2} n=${l.length} p50=${sorted[Math.floor(l.length / 2)]} max=${sorted[l.length - 1]}`;
    });
    say(`PROBE ${name} launches_ok=${st.launches} hangs=${st.hangs} launch_hangs_with_no_page=${st.noPage} ${summary.join("; ")}`);
    say(`PROBE-COOKIES ${name} ${[...st.cookies].map(([k, v]) => `[${k}]x${v}`).join(" ")}`);
    say(`PROBE-TABS ${name} ${[...st.tabs].map(([k, v]) => `[${k}]x${v}`).join(" ")}`);
  }
}

it("measures where Chrome stops with session restore, with and without the saved tabs", async () => {
  await measure();
  expect(true).toBe(true);
}, 2_400_000);
