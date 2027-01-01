import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGENT_SESSION_VARIABLES } from "turno-core/cli";
import { expect, it } from "vitest";
import { takeCompact } from "../../src/compact-output.js";
import { sandbox } from "../helpers/sandbox.js";

it("auto reads only session markers and leaves terminals alone", () => {
  const env = Object.defineProperty({ CURSOR_AGENT: "1", TURNO_BROWSER_COMPACT: "auto" }, "OTHER", {
    enumerable: true,
    get() {
      throw new Error("unrelated variable read");
    },
  });
  expect(takeCompact([], env, false).compact).toBe(true);
  expect(takeCompact([], env, true).compact).toBe(false);
  expect(takeCompact(["--compact-output=on"], env, true).compact).toBe(true);
});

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
  // The doctor's display line reads the X servers running on the machine, and the Chrome tests in
  // other files start and stop their own, so the two runs compared here could see different ones.
  // A set DISPLAY gives both runs the same line.
  sb.env.DISPLAY = ":0";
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
    const compare = (args: string[], expected: string, bin = "cli/main") => {
      const normal = run(args, "off", bin);
      const short = run(args, "on", bin);
      expect(short.code).toBe(normal.code);
      expect(short.err).toBe(normal.err);
      const plain = (text: string) => text.trim().replace(/\s+/g, " ");
      const output = plain(short.out);
      for (const line of normal.out.split("\n")) {
        if (args[0] !== "doctor" || /^(?:-|!|x|fix:|manual:|optional:)/.test(line.trim())) {
          if (line.trim()) expect(output).toContain(plain(line));
        }
      }
      for (const r of [normal, short]) expect((r.out + r.err).replace(/\s+/g, " ")).toContain(expected);
      return short;
    };
    for (const cmd of ["list", "identities"]) expect(compare([cmd], "turno-browser add <id>").code).toBe(0);
    expect(compare(["--help", "--background"], "--background needs --identity", "bin/mcp").code).toBe(2);
    expect(compare(["--help", "--cursor", "on"], "--cursor is deprecated", "bin/mcp").code).toBe(0);
    expect(compare(["show", "missing"], "turno-browser add missing").code).not.toBe(0);
    expect(run(["add", "work"], "off").code).toBe(0);
    compare(["show", "work"], "tracing stops pages from loading images and frames of other sites");
    sb.env.TURNO_SECRET_STORE = "unknown";
    expect(compare(["doctor", "--no-launch"], "set TURNO_SECRET_STORE to system").code).toBe(1);
    delete sb.env.TURNO_SECRET_STORE;
    if (process.platform !== "win32") {
      const path = sb.env.PATH;
      sb.env.PATH = sb.home;
      compare(["doctor", "--no-launch"], "secret store: none found");
      sb.env.PATH = path ?? "";
    }
    expect(run(["__complete", "--", "--compact-output", ""], "off").out.trim().split("\n").sort()).toEqual([
      "auto",
      "off",
      "on",
    ]);

    for (const args of [["list"], ["show", "work"], ["doctor", "--no-launch"]]) {
      const normal = run(args, "off");
      const short = run([...args, "--color", "always"], "auto");
      expect(short.code).toBe(normal.code);
      expect(short.out).not.toContain("\x1b");
      expect(short.out.length).toBeGreaterThan(0);
      expect(short.out.length).toBeLessThan(normal.out.length);
    }
    expect(run(["list", "--json"], "on")).toEqual(run(["list", "--json"], "off"));
    expect(run(["--compact-output", "on", "--help"], "off").out).not.toContain("a browser your agents use");
    expect(run(["--compact-output=on", "--help"], "off", "bin/mcp").out).toContain("--compact-output");
    expect(run(["--compact-output=bad"], "off", "bin/mcp").code).toBe(2);
  } finally {
    sb.cleanup();
  }
}, 120000);

it("keeps the engine failure when writing the bench report also fails", () => {
  const sb = sandbox();
  try {
    // A file where both directories belong makes profile creation fail before any launch.
    const file = sb.write("blocked", "x");
    const run = (mode: string) => {
      const r = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url)),
          "bench",
          "--engine",
          "chrome-headless",
          "--only-urls",
          "--url",
          "http://127.0.0.1/",
          "--yes",
        ],
        {
          env: { ...sb.env, TMPDIR: file, TEMP: file, TMP: file, TURNO_STATE_DIR: file, TURNO_BROWSER_COMPACT: mode },
          encoding: "utf8",
          timeout: 30000,
        },
      );
      expect(r.error).toBeUndefined();
      expect(r.stderr).toContain("failed to launch");
      expect(r.stderr).toMatch(/mkdir.*bench/);
      return { code: r.status, out: r.stdout, err: r.stderr.replace(/turno-bench-[a-zA-Z0-9]+/g, "turno-bench") };
    };
    const normal = run("off");
    expect(normal.code).not.toBe(0);
    expect(run("on")).toEqual(normal);
  } finally {
    sb.cleanup();
  }
}, 60000);
