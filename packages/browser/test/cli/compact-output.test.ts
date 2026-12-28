import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGENT_SESSION_VARIABLES } from "turno-core/cli";
import { expect, it } from "vitest";
import { takeCompact } from "../../src/compact-output.js";
import { sandbox } from "../helpers/sandbox.js";

it("uses only active session markers in auto mode, independently of prompts", () => {
  for (const key of AGENT_SESSION_VARIABLES) {
    const env = { [key]: "1", TURNO_NO_INPUT: "0" };
    expect(takeCompact([], env).compact).toBe(false);
    expect(takeCompact(["--compact-output=auto"], env).compact).toBe(true);
    for (const v of ["", "0", "false"])
      expect(takeCompact([], { [key]: v, TURNO_BROWSER_COMPACT: "auto" }).compact).toBe(false);
  }
  expect(takeCompact([], { TURNO_NO_INPUT: "1", TURNO_BROWSER_COMPACT: "auto" }).compact).toBe(false);
  expect(
    takeCompact(["--compact-output", "off", "--", "--compact-output=on"], { TURNO_BROWSER_COMPACT: "on" }),
  ).toEqual({ compact: false, argv: ["--", "--compact-output=on"] });
  expect(() => takeCompact(["--compact-output"], {})).toThrow(/auto/);
  expect(() => takeCompact([], { TURNO_BROWSER_COMPACT: "bad" })).toThrow(/TURNO_BROWSER_COMPACT/);
});

it("shrinks text and keeps structured output and exit codes", () => {
  const sb = sandbox();
  try {
    const run = (args: string[], mode: string, bin = "cli/main") => {
      const r = spawnSync(
        process.execPath,
        [fileURLToPath(new URL(`../../dist/${bin}.js`, import.meta.url)), ...args],
        {
          env: { ...sb.env, TURNO_BROWSER_COMPACT: mode, TURNO_NO_INPUT: "1", CURSOR_AGENT: "1" },
          encoding: "utf8",
          timeout: 30000,
        },
      );
      expect(r.error).toBeUndefined();
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    expect(run(["add", "work"], "off").code).toBe(0);
    for (const args of [["list"], ["show", "work"], ["doctor", "--no-launch"]]) {
      const normal = run(args, "off");
      const short = run([...args, "--color", "always"], "auto");
      expect(short.code).toBe(normal.code);
      expect(short.out).not.toContain("\x1b");
      expect(short.out.length).toBeGreaterThan(0);
      expect(short.out.length).toBeLessThan(normal.out.length);
    }
    expect(run(["list", "--json"], "on")).toEqual(run(["list", "--json"], "off"));
    expect(run(["--compact-output", "on", "--help"], "off").out).not.toContain("New here");
    expect(run(["--compact-output=on", "--help"], "off", "bin/mcp").out).toContain("--compact-output");
    expect(run(["--compact-output=bad"], "off", "bin/mcp").code).toBe(2);
  } finally {
    sb.cleanup();
  }
}, 60000);
