import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ATTACH_COOLDOWN_MS, COOLDOWN_MS, CooldownTable, cooldownPath } from "../src/cooldown.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const T0 = Date.parse("2026-12-14T09:00:00.000Z");
const block = { site: "www.example.com", kind: "api-block" as const, host: "api.example.com", path: "/v1/*" };
const high = { ...block, status: 403, confidence: "high" as const, vendor: "x" };

describe("site cool-down", () => {
  it("starts only on a high-confidence refusal, never on a possible one of any status", () => {
    const table = new CooldownTable(undefined, COOLDOWN_MS, () => T0);
    for (const status of [401, 403, 406, 429]) table.note({ ...block, status, confidence: "possible" });
    expect(table.refusal("https://www.example.com/")).toBeUndefined();
    table.note({ ...block, status: 403, confidence: "high", vendor: "cloudflare" });
    expect(table.refusal("https://shop.example.com/cart?x=1")).toBe(
      "SITE_COOLDOWN: example.com refused this browser at 2026-12-14T09:00:00.000Z (403 from cloudflare's block on api.example.com/v1/*). Requests to it are held for 15 more minutes (until 2026-12-14T09:15:00.000Z). Work on another site meanwhile, or ask the person.",
    );
    expect(table.refusal("https://other.example/")).toBeUndefined();
  });

  it("ends after its duration, 60 minutes in attach mode, and keeps no file there", () => {
    let now = T0;
    const table = new CooldownTable(undefined, ATTACH_COOLDOWN_MS, () => now);
    table.note(high);
    now = T0 - 36_000_000; // a clock set back: another refusal does not shorten the end
    table.note(high);
    now = T0 + 59 * 60_000 + 1;
    expect(table.refusal("https://www.example.com/")).toContain("held for 1 more minute (until 2026-12-14T10:00");
    now += 60_000;
    expect(table.refusal("https://www.example.com/")).toBeUndefined();
    expect(existsSync(cooldownPath("school", sb.env))).toBe(false);
  });

  it("survives a restart on an identity's own profile; a far end or a failed write is said once", () => {
    const file = cooldownPath("school", sb.env);
    const at = (t: number) => new CooldownTable(file, COOLDOWN_MS, () => t);
    at(T0).note(high);
    expect(at(T0 + 60_000).refusal("https://example.com/")).toContain("held for 14 more minutes");
    at(T0 + 16 * 60_000).note({ ...high, site: "a.example" });
    expect(readFileSync(file, "utf8")).not.toContain('"example.com"'); // an ended one goes on the next write
    const far = `{"since":"2026-12-14T09:00:00Z","until":"2026-12-20T09:00:00Z","host":"a","path":"/","status":403,"vendor":"x"}`;
    writeFileSync(file, `{"sites":{"example.com":${far}}}`);
    mkdirSync(`${file}.${process.pid}.tmp`); // a write that fails holds the cool-down, and says so once
    const table = at(T0);
    expect(table.refusal("https://example.com/")).toMatch(/15 more minutes .* away.* not be kept .*\(E[A-Z]+\)/);
    expect(table.refusal("https://example.com/")).not.toMatch(/away|not be kept/);
    writeFileSync(file, "{}");
    expect(() => at(T0)).toThrow(/cooldown\.json cannot be read as a cool-down file/);
  });
});
