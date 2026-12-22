import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseFlags } from "turno-core/cli";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BackgroundState } from "../../src/background-state.js";
import type { BackgroundSession, OpenSessionOptions } from "../../src/client.js";
import { type BackgroundDoDeps, backgroundTransport } from "../../src/cli/do-background.js";
import { PACKAGE_VERSION } from "../../src/runtime-stats.js";
import { type Sandbox, sandbox, expectMode } from "../helpers/sandbox.js";
import { fakeIo } from "./helpers.js";

/**
 * The background transport of `turno-browser do` on a fake client: the first command opens a
 * session and saves it, the next continues it, `end` ends it, and a session of a server that
 * is gone is not continued. The real server and Chrome are in the bin and chrome tests.
 */

const OWNER = { pid: process.pid, command: "/bin/zsh" };

interface Fake {
  deps: BackgroundDoDeps;
  opened: OpenSessionOptions[];
  ended: string[];
  calls: string[];
  server: { pid: number } | undefined;
  /** The turno-browser version the server runs. */
  version: string;
  failNext: boolean;
  /** What each command told `owner`: whether its session is named. */
  named: boolean[];
  /** The folder the next command runs in. */
  cwd: string;
}

function fake(): Fake {
  const f: Fake = {
    opened: [],
    ended: [],
    calls: [],
    server: { pid: 4242 },
    version: "0.0.0",
    failNext: false,
    named: [],
    cwd: "/work/a",
    deps: undefined!,
  };
  let next = 0;
  const state = (): BackgroundState => ({
    v: 1,
    pid: f.server!.pid,
    identity: "school",
    version: f.version,
    startedAt: "2026-11-19T10:00:00.000Z",
    idleMs: 900_000,
    transport: "socket",
    socket: "/tmp/sock",
  });
  const known = new Set<string>();
  f.deps = {
    owner: (_env, named) => {
      f.named.push(named);
      return OWNER;
    },
    identityExists: (id) => id === "school",
    cwd: () => f.cwd,
    backgroundStatus: () => (f.server ? state() : undefined),
    async openBackgroundSession(_id, options = {}) {
      f.opened.push(options);
      if (!f.server) f.server = { pid: 5151 };
      const resumed = options.session !== undefined && known.has(options.session.id);
      const id = resumed ? options.session!.id : `s${++next}`;
      known.add(id);
      const session: BackgroundSession = {
        id,
        protocolVersion: "2025-06-18",
        resumed,
        state: state(),
        listTools: async () => [],
        async callTool(name) {
          f.calls.push(`${id}:${name}`);
          if (f.failNext) {
            f.failNext = false;
            throw new Error("the identity's one-session lease is held by another session");
          }
          return { content: [{ type: "text", text: "### Result\nok" }] };
        },
        async end() {
          known.delete(id);
          f.ended.push(id);
        },
        async close() {},
      };
      return session;
    },
  };
  return f;
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const p = (args: string[] = []) => parseFlags(args, { session: { type: "string" } });
const savedFile = (name = "default") =>
  join(
    sb.home,
    ".local",
    "state",
    "turno",
    "browser",
    "identities",
    "school",
    "background",
    "do",
    `${OWNER.pid}.${name}.json`,
  );

describe("the background transport of do", () => {
  it("opens a session, saves it privately, and continues it in the next command", async () => {
    const f = fake();
    const io = fakeIo(sb.env);
    const t = backgroundTransport(f.deps);
    const first = await t.target("school", p(), io);
    expect(first.head).toEqual({ identity: "school", server: "background", profile: null });
    expect(await first.session(async (s) => [s.resumed, (await s.call("browser_navigate", {}, 1000)).content])).toEqual(
      [false, [{ type: "text", text: "### Result\nok" }]],
    );
    expect(f.opened[0]).toMatchObject({ owner: OWNER.pid, env: sb.env });
    expect(f.opened[0]!.session).toBeUndefined();
    const saved = JSON.parse(readFileSync(savedFile(), "utf8"));
    expect(saved).toMatchObject({ v: 1, identity: "school", serverPid: 4242, sessionId: "s1", name: "default" });
    expectMode(savedFile(), 0o600);

    const second = await backgroundTransport(f.deps).target("school", p(), io);
    expect(second.describe(io).open).toBe(true);
    expect(await second.session(async (s) => (await s.call("browser_snapshot", {}, 1000), s.resumed))).toBe(true);
    expect(f.opened[1]!.session).toEqual({ id: "s1", protocolVersion: "2025-06-18" });
    expect(f.calls).toEqual(["s1:browser_navigate", "s1:browser_snapshot"]);

    expect(await second.end()).toBe(true);
    expect(f.ended).toEqual(["s1"]);
    expect(existsSync(savedFile())).toBe(false);
    expect(await second.end()).toBe(false);
  });

  it("keeps a session in its first folder even after a pause", async () => {
    const f = fake();
    f.version = PACKAGE_VERSION;
    const run = async (cwd: string) => {
      f.cwd = cwd;
      const io = fakeIo(sb.env);
      const t = await backgroundTransport(f.deps).target("school", p(), io);
      await t.session(async (s) => await s.call("browser_snapshot", {}, 1000));
      return io.errors;
    };
    expect(await run("/work/a")).toEqual([]);
    expect(await run("/work/a")).toEqual([]);
    const hint = "run it with --session <new name> from this folder";
    await expect(run("/work/b")).rejects.toThrow(hint);
    const saved = JSON.parse(readFileSync(savedFile(), "utf8"));
    writeFileSync(savedFile(), JSON.stringify({ ...saved, usedAt: new Date(Date.now() - 11_000).toISOString() }));
    await expect(run("/work/b")).rejects.toThrow(hint);
    expect(await run("/work/a")).toEqual([]);
    f.cwd = "/work/b";
    const transport = backgroundTransport(f.deps);
    const close = await transport.target("school", p(), fakeIo(sb.env), "close");
    await close.session(async (s) => {
      await s.call("browser_close", {}, 1000);
      await s.end();
    });
    expect(existsSync(savedFile())).toBe(false);
    await run("/work/a");
    f.cwd = "/work/b";
    expect(await (await transport.target("school", p(), fakeIo(sb.env), "end")).end()).toBe(true);
  });

  it("tells the owner lookup whether the session is named", async () => {
    const f = fake();
    await backgroundTransport(f.deps).target("school", p(), fakeIo(sb.env));
    await backgroundTransport(f.deps).target("school", p(["--session", "review"]), fakeIo(sb.env));
    await backgroundTransport(f.deps).target("school", p(), fakeIo({ ...sb.env, TURNO_BROWSER_SESSION: "review" }));
    expect(f.named).toEqual([false, true, true]);
  });

  it("reads the process table once per command and gives that reading to every check that uses it", async () => {
    const f = fake();
    let reads = 0;
    /** The calls that came without the shared reading. */
    const without: string[] = [];
    const inner = f.deps;
    const deps: BackgroundDoDeps = {
      ...inner,
      procTable: () => {
        reads++;
        return new Map();
      },
      owner: (env, named, table) => {
        table();
        return inner.owner(env, named, table);
      },
      backgroundStatus: (id, options) => {
        if (options?.procTable) options.procTable();
        else without.push("status");
        return inner.backgroundStatus(id, options);
      },
      openBackgroundSession: (id, options = {}) => {
        if (options.procTable) options.procTable();
        else without.push("open");
        return inner.openBackgroundSession(id, options);
      },
    };
    const io = fakeIo(sb.env);
    const t = await backgroundTransport(deps).target("school", p(), io);
    await t.session((s) => s.call("browser_navigate", {}, 1000)); // opens: a status check, then a connection
    t.describe(io); // a status check twice
    await t.session((s) => s.call("browser_snapshot", {}, 1000)); // continues
    await t.end(); // a status check, then a connection
    t.afterEnd?.();
    expect(without).toEqual([]);
    expect(reads).toBe(1);
    // The next command reads it anew.
    await backgroundTransport(deps).target("school", p(), io);
    expect(reads).toBe(2);
  });

  it("does not continue a session of a server that is gone", async () => {
    const f = fake();
    const io = fakeIo(sb.env);
    const t = await backgroundTransport(f.deps).target("school", p(), io);
    await t.session((s) => s.call("browser_navigate", {}, 1000));
    f.server = { pid: 9999 }; // another server now
    expect(t.describe(io).open).toBe(false);
    await t.session(async (s) => {
      expect(s.resumed).toBe(false);
      await s.call("browser_snapshot", {}, 1000);
    });
    expect(f.opened[1]!.session).toBeUndefined();
    expect(JSON.parse(readFileSync(savedFile(), "utf8")).serverPid).toBe(9999);
  });

  it("keeps sessions apart by name, and ends a new session whose first call fails", async () => {
    const f = fake();
    const io = fakeIo(sb.env);
    const t = await backgroundTransport(f.deps).target("school", p(["--session", "two"]), io);
    f.failNext = true;
    await expect(t.session((s) => s.call("browser_navigate", {}, 1000))).rejects.toThrow(
      /^browser_navigate: the identity's one-session lease is held by another session$/,
    );
    expect(f.ended).toEqual(["s1"]);
    expect(existsSync(savedFile("two"))).toBe(false);
    await t.session((s) => s.call("browser_navigate", {}, 1000));
    expect(existsSync(savedFile("two"))).toBe(true);
    expect(existsSync(savedFile())).toBe(false);
  });

  it("notes once per server that the background server runs another turno-browser", async () => {
    const f = fake();
    const io = fakeIo(sb.env);
    const run = async () =>
      await (await backgroundTransport(f.deps).target("school", p(), io)).session((s) =>
        s.call("browser_snapshot", {}, 1000),
      );
    const note = (pid: number) =>
      `note: the background server of school (pid ${pid}) runs turno-browser 0.0.0, another version than the installed ${PACKAGE_VERSION}; turno-browser background restart school --when-idle starts the installed one once its calls end`;
    await run();
    await run();
    expect(io.errors).toEqual([note(4242)]);
    f.server = { pid: 5151 };
    await run();
    await run();
    expect(io.errors).toEqual([note(4242), note(5151)]);
    f.server = { pid: 6161 };
    f.version = PACKAGE_VERSION;
    await run();
    expect(io.errors).toHaveLength(2);
  });

  it("forgets the saved sessions of owners that exited, and their lock files", async () => {
    const dir = dirname(savedFile());
    mkdirSync(dir, { recursive: true });
    // An owner pid above any pid limit is gone; a command killed while it held the lock leaves it behind.
    for (const f of ["999999999.default.json", "999999999.default.json.lock", `${OWNER.pid}.default.json.lock`])
      writeFileSync(join(dir, f), "");
    await backgroundTransport(fake().deps).target("school", p(), fakeIo(sb.env));
    expect(readdirSync(dir)).toEqual([`${OWNER.pid}.default.json.lock`]);
  });

  it("goes on when it cannot write that it noted the version", async () => {
    const f = fake();
    const io = fakeIo(sb.env);
    // A folder where the marker file goes: the write fails.
    mkdirSync(join(dirname(savedFile()), "version-noted"), { recursive: true });
    const t = await backgroundTransport(f.deps).target("school", p(), io);
    await t.session((s) => s.call("browser_snapshot", {}, 1000));
    await t.session((s) => s.call("browser_snapshot", {}, 1000));
    expect(io.errors).toHaveLength(2);
    expect(io.errors[0]).toMatch(/^note: the background server of school \(pid 4242\) runs turno-browser 0\.0\.0/);
    expect(io.lines).toEqual([]);
  });

  it("says when the identity does not exist, and describes a server that is not running", async () => {
    const f = fake();
    f.server = undefined;
    const io = fakeIo(sb.env);
    await expect(backgroundTransport(f.deps).target("nobody", p(), io)).rejects.toThrow(
      'browser identity "nobody" does not exist (turno-browser add nobody)',
    );
    const t = await backgroundTransport(f.deps).target("school", p(), io);
    const { open, lines } = t.describe(io);
    expect(open).toBe(false);
    expect(lines).toContain("server: not running; the next action starts it");
    expect(lines).toContain(`session: default, owned by zsh (pid ${OWNER.pid})`);
  });
});
