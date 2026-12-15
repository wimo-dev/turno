import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTACH_COOLDOWN_MS,
  COOLDOWN_MS,
  COOLDOWN_READ_TOOLS,
  CooldownTable,
  cooldownPath,
  pageBlockVendor,
} from "../src/cooldown.js";
import { TURNO_TOOLS, allOptInTools } from "../src/tools.js";
import { upstream } from "../src/upstream.js";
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
      "SITE_COOLDOWN: example.com refused this browser at 2026-12-14T09:00:00.000Z (403 from cloudflare's block on api.example.com/v1/*). Requests to it are held for 15 more minutes (until 2026-12-14T09:15:00.000Z). Leave the site until then, or tell the person.",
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
    const far = `{"since":"2026-12-14T19:00:00Z","until":"2026-12-14T19:15:00Z","by":"x"}`; // a clock set back
    writeFileSync(file, `{"sites":{"example.com":${far}}}`);
    mkdirSync(`${file}.${process.pid}.tmp`); // a write that fails holds the cool-down, and says so once
    const table = at(T0);
    expect(table.refusal("https://example.com/")).toMatch(
      /at 2026-12-14T09:00:00\.000Z .*15 more minutes .* away.* not be kept .*\(E[A-Z]+\)/,
    );
    expect(table.refusal("https://example.com/")).not.toMatch(/away|not be kept/);
    for (const bad of ["{}", `{"sites":{"a.example":{"until":"2026-12-20T09:00:00Z"}}}`]) {
      writeFileSync(file, bad);
      expect(() => at(T0)).toThrow(/cooldown\.json cannot be read as a cool-down file/);
    }
  });

  it("ends a cool-down by hand for a running server, which never writes the clear, whatever the clocks", () => {
    const file = cooldownPath("school", sb.env);
    const clears = file.replace("cooldown.json", "cooldown-clears.json");
    let now = T0;
    const server = new CooldownTable(file, COOLDOWN_MS, () => now);
    server.note(high);
    expect(server.refusal("https://example.com/")).toContain(
      "tell the person: they can end it once the site works for them again with `turno-browser reputation school --clear-cooldown example.com` in their own terminal.",
    );
    // The command's clock is an hour behind, and the server writes another site before it reads the clear.
    expect(new CooldownTable(file, COOLDOWN_MS, () => T0 - 3_600_000).clear("www.example.com")).toBe(true);
    server.note({ ...high, site: "a.example" });
    expect(server.refusal("https://example.com/")).toBeUndefined();
    expect(new CooldownTable(file, COOLDOWN_MS, () => T0).until("example.com")).toBeUndefined();
    now = T0 + 60_000; // a later refusal starts a cool-down the clear does not name
    server.note(high);
    expect(server.refusal("https://example.com/")).toContain("held for 15 more minutes");
    expect(new CooldownTable(file, COOLDOWN_MS, () => now).clear("example.org")).toBe(false);
    writeFileSync(clears, '{"clears":{"example.com":1}}');
    expect(() => server.refusal("https://example.com/")).toThrow(
      /clears\.json cannot be read .*; remove it, and the cool-downs it ended hold again until their end$/,
    );
    writeFileSync(file, '{"sites":[]}');
    expect(() => new CooldownTable(file, COOLDOWN_MS)).toThrow(
      /cooldown\.json cannot be read as a cool-down file; remove it and restart the server$/,
    );
  });

  it("says when the last cool-down it applies ends, and when that moved", () => {
    const file = cooldownPath("school", sb.env);
    let now = T0;
    const table = new CooldownTable(file, COOLDOWN_MS, () => now);
    let changes = 0;
    table.onChange = () => changes++;
    expect(table.lastEnd()).toBeUndefined();
    table.note(high);
    now += 60_000;
    table.note({ ...high, site: "a.example" });
    expect([table.lastEnd(), changes]).toEqual([T0 + 16 * 60_000, 2]);
    new CooldownTable(file, COOLDOWN_MS, () => now).clear("a.example");
    expect([table.lastEnd(), changes]).toEqual([T0 + 15 * 60_000, 3]); // a clear made elsewhere, found once
    expect([table.lastEnd(), changes]).toEqual([T0 + 15 * 60_000, 3]);
    rmSync(file.replace("cooldown.json", "cooldown-clears.json")); // its cool-down holds again
    expect([table.lastEnd(), changes]).toEqual([T0 + 16 * 60_000, 4]);
    writeFileSync(
      file,
      `{"sites":{"b.example":{"since":"2026-12-14T09:00:00Z","until":"2026-12-15T09:00:00Z","by":"x"}}}`,
    );
    expect(new CooldownTable(file, COOLDOWN_MS, () => now).lastEnd()).toBe(now + COOLDOWN_MS); // a far end, capped
  });

  it("cools a site down on a vendor's block page of its own, never on a captcha page with the same mark", () => {
    const mark = "cloudflare: ray id";
    expect(pageBlockVendor({ site: "a.example", kind: "captcha", markers: ["verify you are human", mark] })).toBe(
      undefined,
    );
    expect(pageBlockVendor({ site: "a.example", kind: "block", markers: ["access denied"] })).toBe(undefined);
    const table = new CooldownTable(undefined, COOLDOWN_MS, () => T0);
    table.notePage({ site: "www.example.com", kind: "block", markers: [mark] });
    expect(table.refusal("https://api.example.com/")).toMatch(
      /^SITE_COOLDOWN: example\.com .* \(cloudflare's block page\)/,
    );
  });

  it("sorts every tool: one of COOLDOWN_READ_TOOLS runs on a cooling site's tab, any other is refused there", () => {
    // They type, click, run code, sign in, solve, change what the site stores, or make the page fetch again.
    const acting =
      `click type press_key press_sequentially keydown keyup fill_form select_option check uncheck hover drag
      drop file_upload mouse_click_xy mouse_down mouse_up mouse_move_xy mouse_drag_xy mouse_wheel evaluate evaluate_page
      run_code_unsafe handle_dialog reload login solve_captcha passkey_register webmcp_call cookie_set cookie_delete
      cookie_clear localstorage_set localstorage_delete localstorage_clear sessionstorage_set sessionstorage_delete
      sessionstorage_clear set_storage_state navigate_back navigate_forward resize emulate_media network_state_set
      resume act`
        .match(/\S+/g)!
        .map((n) => `browser_${n}`);
    const all = [...upstream().tools.browserTools, ...TURNO_TOOLS, ...allOptInTools()].map((t) => t.schema.name);
    expect(all.filter((t) => COOLDOWN_READ_TOOLS.has(t) === acting.includes(t))).toEqual([]);
    expect([...COOLDOWN_READ_TOOLS, ...acting].filter((t) => !all.includes(t))).toEqual([]);
  });
});
