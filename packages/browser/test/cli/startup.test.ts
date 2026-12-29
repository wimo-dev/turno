import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import module from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { SUBCOMMANDS } from "../../src/cli/main.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli } from "./helpers.js";

/**
 * What the built `turno-browser` loads to answer a command. `do` is what an agent runs again and
 * again, so it loads its own modules and not the ones behind the other commands (the host, the
 * doctor, the vault, the engines); `--version` loads nothing of the browser.
 */

const DIST = join(realpathSync(fileURLToPath(new URL("../../", import.meta.url))), "dist");
const DIST_MAIN = join(DIST, "cli", "main.js");
// The load hook needs module.registerHooks (Node 22.15 and later) and a built CLI.
const READY = existsSync(DIST_MAIN) && typeof (module as { registerHooks?: unknown }).registerHooks === "function";

const HOOK = `import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({ load(url, context, next) { if (url.startsWith("file:")) appendFileSync(process.env.TRACE_OUT, url + "\\n"); return next(url, context); } });
`;

/**
 * The most modules of this package `do` may load: the 20 it loads today (main.js and the compile
 * cache among them) and 10% more. A new import on that path raises the count; load the new module
 * only where it is used.
 */
const DO_MODULES = 22;

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** What `args` print, and the modules of this package (relative to dist/) the program loads for them. */
function run(args: string[]): { code: number | null; out: string; err: string; modules: string[] } {
  const hook = sb.write("hook.mjs", HOOK);
  const trace = join(sb.home, "trace.txt");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, DIST_MAIN, ...args], {
    env: { ...sb.env, TURNO_NO_INPUT: "1", TRACE_OUT: trace },
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(r.error).toBeUndefined();
  const urls = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
  const modules = urls
    .map((u) => fileURLToPath(u))
    .filter((f) => f.startsWith(DIST + sep))
    // The names are POSIX paths on every system, so the lists below read the same on Windows.
    .map((f) => relative(DIST, f).split(sep).join("/"))
    .sort();
  return { code: r.status, out: r.stdout, err: r.stderr, modules };
}

describe("the command names the program knows without loading the table", () => {
  it("are the names of the table, hidden ones included", () => {
    const table = Object.keys(cli({} as BrowserFunctions).subs);
    expect([...SUBCOMMANDS].sort()).toEqual(table.sort());
  });
});

describe.skipIf(!READY)("what the turno-browser program loads", () => {
  it("loads a small closure for do, without the host, the api or the other commands", () => {
    const r = run(["do", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("turno-browser do <id> <action>");
    expect(r.modules).not.toContain("host.js");
    expect(r.modules).not.toContain("api.js");
    expect(r.modules).not.toContain("cli/commands.js");
    expect(r.modules.length, r.modules.join("\n")).toBeLessThanOrEqual(DO_MODULES);
  });

  it("loads the same closure for the short form <id> <action>, and not the table, for an identity that is not there", () => {
    const r = run(["work", "snapshot"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('browser identity "work" does not exist');
    expect(r.modules).not.toContain("host.js");
    expect(r.modules).not.toContain("api.js");
    expect(r.modules).not.toContain("cli/commands.js");
    expect(r.modules.length, r.modules.join("\n")).toBeLessThanOrEqual(DO_MODULES);
  });

  it("loads no browser code for --version", () => {
    const r = run(["--version"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^turno-browser \d+\.\d+\.\d+/);
    expect(r.modules).toEqual(["arg-separator.js", "cli/main.js", "compile-cache.js", "ids.js", "runtime-stats.js"]);
  });
});
