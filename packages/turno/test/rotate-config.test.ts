import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_PAUSE_PROMPT,
  DEFAULT_RESUME_PROMPT,
  type RotateConfig,
  parseConfig,
} from "../src/core/config.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const parse = (text: string) => parseConfig(text, "x", sb.env);

describe("[rotate] in config.toml", () => {
  it("leaves rotate undefined without the table, so rotation is off", () => {
    expect(parse("").rotate).toBeUndefined();
    expect(parse('default = "work"\n[profiles.work]\n').rotate).toBeUndefined();
  });

  it("takes the defaults from an empty table", () => {
    const defaults: RotateConfig = {
      enabled: true,
      threshold: 95,
      exclude: [],
      pool: [],
      launcher: "turno",
      terminal: "auto",
      pausePrompt:
        "Your account is at {percent}% with its reset in {reset_in}. turno will move this session to the {target} profile. Write a resume note with the exact next step, release any locks, then run: turno rotate ready",
      resumePrompt:
        "Continue from your resume note. This session moved from {source} to {target} because {source} was near its limit.",
      readyTimeoutMs: 10 * 60 * 1000,
    };
    expect(parse("[rotate]\n").rotate).toEqual(defaults);
    expect([DEFAULT_PAUSE_PROMPT, DEFAULT_RESUME_PROMPT]).toEqual([defaults.pausePrompt, defaults.resumePrompt]);
  });

  it("reads every key and keeps the prompt placeholders as written", () => {
    const text = [
      "[rotate]",
      "enabled = false",
      "threshold = 80",
      'exclude = ["side"]',
      'pool = ["work", "personal"]',
      'launcher = "/usr/local/bin/wrap"',
      'terminal = "tmux"',
      'pause_prompt = "{session} is at {percent}%, reset in {reset_in}; move to {target}"',
      'resume_prompt = "back from {source} on {target}"',
      'ready_timeout = "90s"',
    ].join("\n");
    expect(parse(text).rotate).toEqual({
      enabled: false,
      threshold: 80,
      exclude: ["side"],
      pool: ["work", "personal"],
      launcher: "/usr/local/bin/wrap",
      terminal: "tmux",
      pausePrompt: "{session} is at {percent}%, reset in {reset_in}; move to {target}",
      resumePrompt: "back from {source} on {target}",
      readyTimeoutMs: 90_000,
    });
  });

  it("reads a ready_timeout in minutes and in hours with minutes", () => {
    expect(parse('[rotate]\nready_timeout = "15m"\n').rotate?.readyTimeoutMs).toBe(15 * 60 * 1000);
    expect(parse('[rotate]\nready_timeout = "1h30m"\n').rotate?.readyTimeoutMs).toBe(90 * 60 * 1000);
  });

  it.each([
    ["enabled", "enabled = 1"],
    ["threshold", "threshold = 49"],
    ["threshold", "threshold = 100"],
    ["threshold", "threshold = 95.5"],
    ["threshold", 'threshold = "95"'],
    ["exclude", 'exclude = "work"'],
    ["exclude", 'exclude = ["Bad Name"]'],
    ["pool", "pool = [1]"],
    ["pool", 'pool = ["-work"]'],
    ["launcher", 'launcher = "turno --x"'],
    ["launcher", 'launcher = "-turno"'],
    ["launcher", 'launcher = "turno\\nrm"'],
    ["terminal", 'terminal = "screen"'],
    ["pause_prompt", "pause_prompt = 1"],
    ["resume_prompt", "resume_prompt = true"],
    ["ready_timeout", 'ready_timeout = "soon"'],
    ["ready_timeout", 'ready_timeout = "10"'],
    ["ready_timeout", "ready_timeout = 600"],
    ["ready_timeout", 'ready_timeout = "0m"'],
  ])("rejects a bad %s: %s", (key, line) => {
    const run = () => parse(`[rotate]\n${line}\n`);
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(`rotate.${key}`);
  });

  it("rejects a profile that is both excluded and in the pool", () => {
    const run = () => parse('[rotate]\nexclude = ["work", "side"]\npool = ["personal", "side"]\n');
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/side/);
  });

  it("rejects [rotate] that is not a table", () => {
    expect(() => parse("rotate = 1\n")).toThrow("[rotate] must be a table");
  });

  it("warns about an unknown key, as other tables do", () => {
    const c = parse("[rotate]\nthreshhold = 90\n");
    expect(c.warnings).toEqual(["unknown key rotate.threshhold (did you mean rotate.threshold?); turno ignores it"]);
    expect(c.rotate?.threshold).toBe(95);
  });
});
