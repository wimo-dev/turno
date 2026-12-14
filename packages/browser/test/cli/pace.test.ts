import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
  api.addIdentity("site", sb.env);
});
afterEach(() => sb.cleanup());

async function run(args: string[]) {
  const io = fakeIo(sb.env);
  expect(await cli(api).run(args[0]!, args.slice(1), io)).toBe(0);
  return io.lines.join("\n");
}
const settings = async () => JSON.parse(await run(["show", "site", "--json"])).settings;
const pace = async () => (await settings()).pace;

describe("the pace on the command line", () => {
  it("adds, replaces and removes budgets one match at a time, and shows them", async () => {
    await run(["set", "site", "--pace", "example.com/search/*=6/1m", "--pace", "*.example.com=30/1h"]);
    await run(["set", "site", "--pace", "Example.COM /search/*=4/1m", "--pace-default", "3s~30%"]);
    expect(await pace()).toEqual({
      budgets: [
        { match: "*.example.com", limit: 30, window: "1h" },
        { match: "example.com/search/*", limit: 4, window: "1m" },
      ],
      default: { interval: "3s", jitter: 30 },
    });
    expect((await settings()).version).toBe(16);
    const shown = await run(["show", "site"]);
    expect(shown).toMatch(
      /pace\s+\*\.example\.com at most 30 per 1h; example\.com\/search\/\* at most 4 per 1m; at least 3s \(±30%\) between the agent's requests to one site/,
    );
    expect(shown).toMatch(/pace covers\s+navigations and fetch\/XHR .*a redirect counts once.*HTTP cache is off/);
    await run(["set", "site", "--pace", " *.Example.COM =", "--pace-default", ""]);
    expect(await pace()).toEqual({ budgets: [{ match: "example.com/search/*", limit: 4, window: "1m" }] });
    await run(["set", "site", "--no-pace"]);
    expect(await pace()).toBeUndefined();
    expect(await run(["show", "site"])).not.toContain("pace covers");
  });

  it("refuses what is not a budget, with the flag's own words", async () => {
    const set = (...args: string[]) => cli(api).run("set", ["site", ...args], fakeIo(sb.env));
    await expect(set("--pace", "example.com/search")).rejects.toThrow(/--pace takes <host\/path>=<n>\/<window>/);
    await expect(set("--pace", "example.com=0/1m")).rejects.toThrow(/limit of "example.com" must be a whole number/);
    await expect(set("--pace", "example.com=6/2d")).rejects.toThrow(/window of "example.com" must be a duration/);
    await expect(set("--pace", "*.com/a=6/1m")).rejects.toThrow(/is not a host with an optional path/);
    await expect(set("--pace-default", "3s~150%")).rejects.toThrow(/jitter must be a whole percent/);
    await expect(set("--pace", "nothere.example.com=")).rejects.toThrow(/no budget has that match/);
    const twice = ["example.com", "Example.com"].map((match) => ({ match, limit: 1, window: "1m" }));
    expect(() => api.writeIdentitySettings("site", { pace: { budgets: twice } }, sb.env)).toThrow(/two budgets have/);
    await expect(set("--pace", "example.com/s?q=1=6/1m")).rejects.toThrow(/cannot have "\?", "#" or spaces/);
    for (const odd of ["example.com//x/*", "example.com/\\x/*"])
      await expect(set("--pace", `${odd}=6/1m`)).rejects.toThrow(/a path with \/\/ or \\ is almost always a typo/);
    await expect(set("--engine", "lightpanda", "--pace", "example.com=6/1m")).rejects.toThrow(/read mode is not paced/);
    expect(await pace()).toBeUndefined();
  });
});
