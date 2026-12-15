import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { appendFileSync } from "node:fs";
import { recordApiBlock, recordChallenge, reputationPath } from "../../src/reputation.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
  api.addIdentity("school", sb.env);
});
afterEach(() => sb.cleanup());

async function run(...args: string[]) {
  const io = fakeIo(sb.env);
  const code = await cli(api)
    .run("reputation", args, io)
    .catch((e: Error) => e.message);
  return { code, out: io.lines.join("\n") };
}

describe("reputation: who saw a site's lines, and one site", () => {
  it("names the engine and browser per site, unknown for lines from before, and keeps one site with --site", async () => {
    const cap = { kind: "captcha" as const, markers: ["captcha"] };
    recordChallenge("school", sb.env, { site: "mail.example.com", ...cap });
    recordChallenge("school", sb.env, { site: "mail.example.com", ...cap, engine: "chrome", browser: "chrome" });
    recordChallenge("school", sb.env, { site: "example.com", ...cap, engine: "camoufox" });
    const block = { host: "other.example", path: "/a", status: 429, confidence: "possible" as const };
    recordApiBlock("school", sb.env, {
      site: "other.example",
      kind: "api-block",
      ...block,
      engine: "chrome",
      browser: "other",
    });
    const text = await run("school");
    expect(text.out).toMatch(/mail\.example\.com .*unknown 1, Google Chrome 1$/m);
    expect(text.out).toMatch(/^ *example\.com .*camoufox 1$/m);
    expect(text.out).toMatch(/other\.example .*another browser 1$/m);
    const one = await run("school", "--site", "https://www.Example.com/x", "--json");
    expect(JSON.parse(one.out)[0].sites.map((s: { site: string; seenBy: unknown }) => [s.site, s.seenBy])).toEqual([
      ["example.com", [{ engine: "camoufox", browser: null, count: 1 }]],
      [
        "mail.example.com",
        [
          { engine: null, browser: null, count: 1 },
          { engine: "chrome", browser: "chrome", count: 1 },
        ],
      ],
    ]);
    expect((await run("school", "--site", "nothing.example")).out).toContain(
      "no challenges recorded for nothing.example",
    );
    expect((await run("school", "--site", "http://")).code).toMatch(/--site takes a host like example\.com/);
  });

  it("counts a line whose engine or browser is not a known value as unknown, and never prints it", async () => {
    recordChallenge("school", sb.env, {
      site: "example.com",
      kind: "captcha",
      markers: ["captcha"],
      engine: "chrome",
      browser: "edge",
    });
    // Lines written by hand or by another tool: a path, an object, a name no engine has.
    const lines = [
      { engine: "/home/someone/bin/chrome", browser: "chrome" },
      { engine: "chrome", browser: { path: "/opt/odd-browser" } },
      { engine: "chrome", browser: "Odd Browser 9" },
      { engine: ["camoufox"] },
    ].map((seen, i) =>
      JSON.stringify({
        ts: `2026-12-1${i}T00:00:00.000Z`,
        site: "example.com",
        kind: "captcha",
        markers: ["captcha"],
        ...seen,
      }),
    );
    appendFileSync(reputationPath("school", sb.env), `${lines.join("\n")}\n`);
    const text = await run("school");
    expect(text.out).toMatch(/example\.com .*Microsoft Edge 1, unknown 4$/m);
    const json = await run("school", "--json");
    expect(JSON.parse(json.out)[0].sites[0].seenBy).toEqual([
      { engine: "chrome", browser: "edge", count: 1 },
      { engine: null, browser: null, count: 4 },
    ]);
    for (const out of [text.out, json.out]) expect(out).not.toMatch(/someone|odd-browser|Odd Browser|object Object/);
  });
});
