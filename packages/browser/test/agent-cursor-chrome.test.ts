import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { CLIENT_META_KEY, SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { LOG_WORDS, NOTCH_WORDS } from "./helpers/notch-words.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The agent cursor on a real Google Chrome, through the built server: with `--cursor on` the
 * page gets the overlay, the model's snapshot and read text never hold it, a click under it
 * still lands, and the model's screenshot is taken with it hidden; with `--cursor off`, and
 * with `auto` on a headless Chrome, the page gets nothing at all. With humanize on, the arrow
 * follows the pointer path; the typing bubble stays up long enough to see; the label stays
 * inside the page; with shared tabs each agent is named and the badge counts the others at work.
 * Every Chrome runs headless on a profile in the test's sandbox HOME.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string, args: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...args],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "Cursor Test Agent", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

type Part = { type: string; text?: string; data?: string };

function textOf(res: unknown): string {
  return ((res as { content: Part[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

/** A client session as mcpd relays it: its id, and the name of the agent behind it. */
interface As {
  session: string;
  agent: string;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, as?: As): Promise<string> {
  const res = await client.callTool({
    name,
    arguments: args,
    ...(as ? { _meta: { [SESSION_META_KEY]: as.session, [CLIENT_META_KEY]: as.agent } } : {}),
  });
  expect(res.isError ?? false, textOf(res)).toBe(false);
  return textOf(res);
}

/** The value a browser_evaluate returned. */
async function evaluate<T>(client: Client, fn: string, as?: As): Promise<T> {
  const text = await call(client, "browser_evaluate", { function: fn }, as);
  const m = /### Result\n([\s\S]*?)(?:\n###|$)/.exec(text);
  if (!m) throw new Error(`no result in ${text}`);
  return JSON.parse(m[1]!.trim()) as T;
}

/** The ref of the element whose snapshot line holds `label`. */
function refOf(snapshot: string, label: string): string {
  const line = snapshot.split("\n").find((l) => l.includes(label));
  const m = line && /\[ref=(e\d+)\]/.exec(line);
  if (!m) throw new Error(`no ref for ${label} in\n${snapshot}`);
  return m[1]!;
}

// The page's own script (the main world) logs what it sees of the overlay: the host element as
// it is added, and every change of its style, so the test knows it was hidden for the screenshot.
const PAGE = `<title>cursor</title>
<style>body { margin: 0; font: 16px sans-serif } #go { position: absolute; left: 300px; top: 200px; width: 160px; height: 44px }
#name { position: absolute; left: 300px; top: 120px }
#edge { position: absolute; right: 4px; top: 320px; width: 70px; height: 32px }</style>
<input id="name" aria-label="Your name"><button id="go">Sign in</button><button id="edge">Help</button>
<script>
  const log = { clicks: 0, hosts: 0, visibility: [], animations: 0 };
  // Kept in a data attribute: the observer below watches only children and style.
  const save = () => {
    const host = document.querySelector("turno-agent-cursor");
    if (host) log.exposed = !!(log.exposed || host.shadowRoot || host.childNodes.length || host.textContent || window.__turnoAgentCursor || document.querySelector(".pill,.trace,.seg"));
    document.body.dataset.log = JSON.stringify(log); };
  document.getElementById("go").addEventListener("click", () => { log.clicks++; save(); });
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeName === "TURNO-AGENT-CURSOR") log.hosts++;
      if (r.type === "attributes" && r.target.nodeName === "TURNO-AGENT-CURSOR") log.visibility.push(r.target.style.visibility);
    }
    save();
  }).observe(document.documentElement, { childList: true, attributes: true, attributeFilter: ["style"], subtree: true });
  // The most animations the page's own script ever sees: the light's are not its to see.
  setInterval(() => { const n = document.getAnimations().length; if (n > log.animations) { log.animations = n; save(); } }, 50);
  save();
</script>`;

async function site(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(() => r())) };
}

interface PageLog {
  clicks: number;
  exposed?: boolean;
  hosts: number;
  visibility: string[];
  animations: number;
}

const pageLog = (client: Client) => evaluate<PageLog>(client, "() => JSON.parse(document.body.dataset.log)");

/** What the overlay shows, read from the utility world where browser_evaluate runs too. */
interface OverlayState {
  connected: boolean;
  cursors: string[];
}
const overlayState = (client: Client) =>
  evaluate<OverlayState | null>(
    client,
    "() => { const p = window.__turnoAgentCursor; return p ? { connected: p.host.isConnected, cursors: [...p.cursors.values()].map((c) => c.label) } : null; }",
  );

/** Each cursor the overlay draws, with where its label is, and the typing bubbles and badge. */
interface Drawn {
  cursors: { label: string; x: number; y: number; moves: number; pillLeft: number; pillRight: number }[];
  typing: string[];
  badge: string;
  width: number;
}
const DRAWN = `() => {
  const p = window.__turnoAgentCursor;
  if (!p) return null;
  return {
    cursors: [...p.cursors.values()].map((c) => {
      const r = c.pill.getBoundingClientRect();
      return { label: c.label, x: c.x, y: c.y, moves: c.moves, pillLeft: r.left, pillRight: r.right };
    }),
    typing: [...p.typing.keys()],
    badge: p.notch ? p.notch.words : p.badgeText.textContent,
    width: window.innerWidth,
  };
}`;
const drawn = (client: Client, as?: As) => evaluate<Drawn | null>(client, DRAWN, as);

/**
 * Watches the overlay's typing bubbles come and go, in the page: when each was put up (its own
 * data-since) and when it was taken down. A busy machine can spend longer than the bubble's
 * moment between two tool calls, so the test waits on these events instead of sampling.
 */
const WATCH_TYPING = `() => {
  const p = window.__turnoAgentCursor;
  if (!p) return false;
  let taken;
  const log = { shown: [], gone: [], down: new Promise((r) => { taken = r; }) };
  window.__typingLog = log;
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.classList?.contains("typing")) log.shown.push(Number(n.dataset.since));
      for (const n of r.removedNodes) if (n.classList?.contains("typing")) { log.gone.push(Date.now()); taken(); }
    }
  }).observe(p.layer, { childList: true });
  return true;
}`;
/** Resolves once a typing bubble has been taken down (or after 10 s, to fail), with what the watcher saw. */
const TYPING_DOWN = `async () => {
  const log = window.__typingLog;
  await Promise.race([log.down, new Promise((r) => setTimeout(r, 10000))]);
  return { shown: log.shown, gone: log.gone };
}`;

describe.skipIf(reason !== undefined)(
  reason ? `the agent cursor on real Chrome (skipped: ${reason})` : "the agent cursor on real Chrome",
  () => {
    it("draws the cursor with --cursor on, out of the snapshot and the text, without blocking a click", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("drawn", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      const snapshot = await call(client, "browser_snapshot");
      await call(client, "browser_type", { element: "Your name", target: refOf(snapshot, "Your name"), text: "Ada" });
      await call(client, "browser_click", { element: "Sign in", target: refOf(snapshot, "Sign in") });

      const log = await pageLog(client);
      expect(log.clicks).toBe(1);
      expect(log.hosts).toBe(1);
      expect(log.exposed).toBe(false);
      const state = await overlayState(client);
      expect(state?.connected).toBe(true);
      expect(state?.cursors).toEqual(["Cursor Test Agent"]);

      const after = await call(client, "browser_snapshot");
      expect(after).not.toMatch(/turno|at work|Cursor Test Agent/);
      const text = await evaluate<string>(client, "() => document.body.innerText");
      expect(text).not.toMatch(/turno|at work|Cursor Test Agent/);
    });

    it("lights the window's edge in the identity's palette, turning while the agent works", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("lit", sb.env);
      writeIdentitySettings("lit", { color: "fern" }, sb.env);
      const client = await start("lit", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      // browser_evaluate is itself a call: once its batch has reached the page, the light is on and
      // turns, unless the system asks for reduced motion (a Windows runner can), where it stands still.
      type Light = { colors: string[]; on: boolean; reduced: boolean; turning: string };
      const read = () =>
        evaluate<Light | null>(
          client,
          "() => { const p = window.__turnoAgentCursor; if (!p) return null; const s = p.halo.style; return { colors: [1, 2, 3].map((i) => s.getPropertyValue('--l' + i)), on: p.shell.classList.contains('on'), reduced: p.reduced, turning: p.turn?.playState ?? 'none' }; }",
        );
      let light = await read();
      for (let i = 0; i < 10 && !light?.on; i++) light = await read();
      expect(light?.on).toBe(true);
      expect(light?.colors).toEqual(["#0B7A5E", "#2EA8C9", "#8FD66A"]);
      expect(light?.turning).toBe(light?.reduced ? "none" : "running");
      expect((await pageLog(client)).animations).toBe(0);
    });

    it("turns the light red with the words when the same call fails again and again, until one works", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("stuck", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      type Seen = { stuck: boolean; badge: string } | null;
      const seen = () =>
        evaluate<Seen>(
          client,
          "() => { const p = window.__turnoAgentCursor; return p ? { stuck: p.shell.classList.contains('stuck'), badge: p.notch?.words } : null; }",
        );
      // The same click on the same element fails three times (STUCK_AFTER): the session looks stuck.
      // Nothing reads the page in between, as browser_evaluate is a call that works.
      for (let i = 0; i < 3; i++) {
        const res = await client.callTool({ name: "browser_click", arguments: { element: "Gone", target: "e9999" } });
        expect(res.isError).toBe(true);
      }
      expect(await seen()).toEqual({
        stuck: true,
        badge: "Looks stuck · Gone: the same step failed 3 times in a row.",
      });
      // That read was itself a call of the session that worked: the light is the agent's again.
      expect((await seen())?.stuck).toBe(false);
    });

    it("narrates each call on the notch as the host names it, and a flow being recorded", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("narrate", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      const snapshot = await call(client, "browser_snapshot");
      await evaluate(client, LOG_WORDS);
      await call(client, "browser_click", { element: "Sign in", target: refOf(snapshot, "Sign in") });
      await call(client, "browser_type", { element: "Your name", target: refOf(snapshot, "Your name"), text: "Ana" });
      // Opening is said on the page being left: what it said stays in the tab's session storage.
      await call(client, "browser_navigate", { url: `${web.url}?again` });
      await evaluate(client, LOG_WORDS);
      const said = await evaluate<string[]>(client, NOTCH_WORDS);
      expect(said).toEqual(expect.arrayContaining(["Opening · 127.0.0.1", "Clicking · Sign in", "Typing · Your name"]));
      expect(said.join("\n")).not.toContain("Ana");
      // A flow being recorded says so from its start, before any step is kept, and stops saying it once it stops.
      await call(client, "browser_record", { action: "start", name: "notch" });
      await expect
        .poll(async () =>
          (await evaluate<string[]>(client, NOTCH_WORDS)).some((w) => w.endsWith("Recording a flow · 0 steps")),
        )
        .toBe(true);
      await call(client, "browser_record", { action: "cancel" });
      await expect
        .poll(async () => (await evaluate<string[]>(client, NOTCH_WORDS)).at(-1))
        .not.toContain("Recording a flow");
    });

    // Two Chrome sessions: on an Intel Mac runner each takes up to 8 s to start.
    it("strokes down to a click's target at presence visual, never in a batch's steps, and adds nothing at fast", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("stroke", ["--presence", "visual"]);
      // A Windows runner can ask for reduced motion, which draws no stroke.
      await call(client, "browser_emulate_media", { reducedMotion: "no-preference" });
      await call(client, "browser_navigate", { url: web.url });
      const strokes = () => evaluate<number | null>(client, "() => window.__turnoAgentCursor?.strokes ?? null");
      await call(client, "browser_click", { element: "Sign in", target: "#go" });
      expect(await strokes()).toBe(1);
      const steps = [
        { tool: "browser_click", arguments: { target: "#edge" } },
        { tool: "browser_click", arguments: { target: "#go" } },
      ];
      await call(client, "browser_batch", { actions: steps });
      expect(await strokes()).toBe(1);
      await call(client, "browser_click", { element: "Help", target: "#edge" });
      expect(await strokes()).toBe(2);
      const fast = await start("still", ["--presence", "fast"]);
      await call(fast, "browser_navigate", { url: web.url });
      await call(fast, "browser_click", { element: "Sign in", target: "#go" });
      expect(await evaluate<boolean>(fast, "() => '__turnoAgentCursor' in window")).toBe(false);
    }, 60_000);

    it("strokes no step of a batch with one session at a time too", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("lone", sb.env);
      writeIdentitySettings("lone", { sharing: "session" }, sb.env);
      const client = await start("lone", ["--presence", "visual"]);
      await call(client, "browser_emulate_media", { reducedMotion: "no-preference" });
      await call(client, "browser_navigate", { url: web.url });
      const strokes = () => evaluate<number | null>(client, "() => window.__turnoAgentCursor?.strokes ?? null");
      const steps = [
        { tool: "browser_click", arguments: { target: "#edge" } },
        { tool: "browser_click", arguments: { target: "#go" } },
      ];
      await call(client, "browser_batch", { actions: steps });
      expect(await strokes()).toBe(0);
      // Away from the batch's last target, so the arrow glides.
      await call(client, "browser_click", { element: "Help", target: "#edge" });
      expect(await strokes()).toBe(1);
    });

    it("hides the overlay while the model's screenshot is taken, then shows it again", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("shot", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      const res = await client.callTool({ name: "browser_take_screenshot", arguments: {} });
      expect(res.isError ?? false, textOf(res)).toBe(false);
      expect((res.content as Part[]).some((c) => c.type === "image")).toBe(true);
      const log = await pageLog(client);
      // Each change of the host's style after it was built: hidden for the shot, then visible.
      expect(log.visibility).toEqual(["hidden", "visible"]);
    });

    it("leaves the page alone with --cursor off, and with auto on a headless Chrome without the live view or with no one in it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      for (const [id, args] of [
        ["off", ["--cursor", "off"]],
        ["auto", []],
        // The live view is on by default, but with no one in it nothing is drawn: the click lands as it is.
        ["unwatched", []],
      ] as const) {
        if (id === "auto") writeIdentitySettings(id, { live: { enabled: false } }, sb.env);
        const client = await start(id, [...args]);
        await call(client, "browser_navigate", { url: web.url });
        const snapshot = await call(client, "browser_snapshot");
        await call(client, "browser_click", { element: "Sign in", target: refOf(snapshot, "Sign in") });
        const log = await pageLog(client);
        expect(log).toEqual({ clicks: 1, hosts: 0, visibility: [], animations: 0 });
        expect(await overlayState(client)).toBeNull();
        expect(await evaluate<boolean>(client, "() => document.querySelector('turno-agent-cursor') === null")).toBe(
          true,
        );
      }
    }, 90_000);

    it("moves the arrow along humanize's pointer path to the point it clicks", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("human", ["--cursor", "on", "--humanize", "light"]);
      await call(client, "browser_navigate", { url: web.url });
      const snapshot = await call(client, "browser_snapshot");
      await call(client, "browser_click", { element: "Sign in", target: refOf(snapshot, "Sign in") });
      expect((await pageLog(client)).clicks).toBe(1);
      const state = await drawn(client);
      const arrow = state?.cursors.find((c) => c.label === "Cursor Test Agent");
      // Many steps of a curved path, ending inside the button (left 300, top 200, 160 by 44).
      expect(arrow?.moves).toBeGreaterThanOrEqual(5);
      expect(arrow?.x).toBeGreaterThanOrEqual(300);
      expect(arrow?.x).toBeLessThanOrEqual(460);
      expect(arrow?.y).toBeGreaterThanOrEqual(200);
      expect(arrow?.y).toBeLessThanOrEqual(244);
    });

    it("keeps the typing bubble up a moment after a fill, then takes it down", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("bubble", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      const snapshot = await call(client, "browser_snapshot");
      expect(await evaluate<boolean>(client, WATCH_TYPING)).toBe(true);
      await call(client, "browser_type", { element: "Your name", target: refOf(snapshot, "Your name"), text: "Ada" });
      const seen = await evaluate<{ shown: number[]; gone: number[] }>(client, TYPING_DOWN);
      // One bubble, up for the overlay's moment (900 ms) even though the fill ends within a frame.
      expect(seen.shown).toHaveLength(1);
      expect(seen.gone).toHaveLength(1);
      expect(seen.gone[0]! - seen.shown[0]!).toBeGreaterThanOrEqual(900);
      expect((await drawn(client))?.typing).toEqual([]);
    });

    it("puts the label left of the arrow near the right edge, inside the page", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("edge", ["--cursor", "on"]);
      await call(client, "browser_navigate", { url: web.url });
      const snapshot = await call(client, "browser_snapshot");
      await call(client, "browser_click", { element: "Help", target: refOf(snapshot, "Help") });
      const state = await drawn(client);
      const arrow = state?.cursors[0];
      expect(arrow?.pillRight).toBeLessThanOrEqual(state!.width);
      expect(arrow?.pillLeft).toBeGreaterThanOrEqual(0);
      expect(arrow!.pillRight).toBeLessThan(arrow!.x + 6);
    });

    it("forgets on the notch the run of a session that ended", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start("ended", ["--cursor", "on"]);
      const A: As = { session: "aaaaaaaa-1111-4111-8111-111111111111", agent: "claude-code" };
      await call(client, "browser_navigate", { url: web.url }, A);
      // Each step count of the run the notch is told, with when, written into the page where a
      // snapshot reads it: after the session ends, a script's result is withheld once its web
      // storage is unread.
      const LOG_RUN = `() => {
        const p = window.__turnoAgentCursor;
        const log = [];
        const out = document.createElement("output");
        document.body.append(out);
        let run = p.run;
        Object.defineProperty(p, "run", { configurable: true, get: () => run, set: (v) => {
          run = v;
          log.push([Date.now(), v ? v.steps : null]);
          out.textContent = "run " + JSON.stringify(log);
        } });
        return true;
      }`;
      await evaluate(client, LOG_RUN, A);
      await call(client, "browser_snapshot", {}, A);
      // The session's end cancels its flow recorder first: once status says so, the end has begun,
      // and A's next call waits for it to finish. Each status call waits for the end too, which
      // gives each tab up to 1 s, so the poll allows for a slow one.
      await call(client, "browser_record", { action: "start", name: "ended" }, A);
      await client.notification({ method: SESSION_ENDED_METHOD, params: { session: A.session } } as never);
      await expect
        .poll(() => call(client, "browser_record", { action: "status" }, A), { timeout: 10_000 })
        .toContain("No named flow is being recorded.");
      const ended = Date.now();
      // A comes back with the same id: its run starts over, at one step once its first call ends.
      await call(client, "browser_snapshot", {}, A);
      const snapshot = await call(client, "browser_snapshot", {}, A);
      const told = JSON.parse(/run (\[\[.*?\]\])/.exec(snapshot)?.[1] ?? "[]") as [number, number | null][];
      const after = told.filter(([at]) => at >= ended).map(([, steps]) => steps ?? 0);
      expect(after.length).toBeGreaterThan(0);
      expect(Math.min(...after)).toBe(1);
    });

    it("with shared tabs names each session's agent and counts the others at work on the notch", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("team", sb.env);
      writeIdentitySettings("team", { sharing: "tabs" }, sb.env);
      const client = await start("team", ["--cursor", "on"]);
      const A: As = { session: "aaaaaaaa-1111-4111-8111-111111111111", agent: "claude-code" };
      const B: As = { session: "bbbbbbbb-2222-4222-8222-222222222222", agent: "codex-mcp-client" };
      const C: As = { session: "cccccccc-3333-4333-8333-333333333333", agent: "claude-code" };
      for (const as of [A, B, C]) await call(client, "browser_navigate", { url: web.url }, as);
      // A shared tab's call is narrated too.
      await evaluate(client, LOG_WORDS, B);
      await call(client, "browser_navigate", { url: web.url }, B);
      expect(await evaluate<string[]>(client, NOTCH_WORDS, B)).toContain("Opening · 127.0.0.1");
      // A waits in its tab while B looks at its own: B's notch counts A.
      const waiting = call(client, "browser_wait_for", { time: 3 }, A);
      await new Promise((r) => setTimeout(r, 600));
      const seenByB = await drawn(client, B);
      await waiting;
      expect(seenByB?.badge).toBe("team · Codex +1");
      expect(seenByB?.cursors.map((c) => c.label)).toContain("Codex");
      expect((await drawn(client, A))?.cursors.map((c) => c.label)).toContain("Claude");
      expect((await drawn(client, C))?.cursors.map((c) => c.label)).toContain("Claude 2");
      // Nobody else at work: no count.
      expect((await drawn(client, B))?.badge).toBe("team");
    }, 60_000);
  },
);
