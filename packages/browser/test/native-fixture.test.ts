import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanHtml } from "../src/captcha-core/detect.js";
import { outside, startCaptchaFixture, type CaptchaFixture } from "./helpers/captcha-fixture.js";

/**
 * The captcha fixture site: one local server whose pages carry each widget's markup, and whose
 * every request is recorded. The test that uses it asks for every page and sees the widget the
 * scan reads in each; a page that reaches outside the fixture is the guard's job (the browser
 * job runs that one with a real context), and here it only checks the page is served.
 */

let fixture: CaptchaFixture;

beforeAll(async () => {
  fixture = await startCaptchaFixture();
});

afterAll(async () => {
  await fixture.close();
});

const WIDGETS: [string, string][] = [
  ["/turnstile", "turnstile"],
  ["/recaptcha", "recaptcha"],
  ["/hcaptcha", "hcaptcha"],
  ["/friendly", "friendlycaptcha"],
  ["/geetest", "geetest"],
  ["/datadome", "datadome"],
  ["/perimeterx", "perimeterx"],
];

describe("the captcha fixture", () => {
  it("serves every widget's markup on its own page, which the scan reads", async () => {
    expect(fixture.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    for (const [path, kind] of WIDGETS) {
      const res = await fetch(`${fixture.url}${path}`);
      expect(res.status).toBe(200);
      expect(scanHtml(await res.text())).toBe(kind);
    }
  });

  it("serves an ordinary page the scan reads as nothing", async () => {
    const res = await fetch(`${fixture.url}/`);
    expect(scanHtml(await res.text())).toBeUndefined();
  });

  it("records every request it got, and answers 404 for a path it does not hold", async () => {
    fixture.requests.length = 0;
    expect((await fetch(`${fixture.url}/nope`)).status).toBe(404);
    expect(fixture.requests.map((r) => r.path)).toContain("/nope");
    expect(fixture.requests[0]!.host).toBe(fixture.host);
  });
});

describe("the guard against a third-party host", () => {
  it("lets the fixture through, and fails on the page that reaches outside it", async () => {
    const continued: string[] = [];
    const aborted: string[] = [];
    let route:
      | ((
          r: { continue(): Promise<void>; abort(reason?: string): Promise<void> },
          request: { url(): string },
        ) => Promise<void>)
      | undefined;
    const context = {
      route: async (_pattern: string, handler: typeof route) => {
        route = handler;
        return undefined;
      },
    };
    outside(context, fixture);
    expect(route).toBeDefined();
    const call = (url: string) =>
      route!(
        {
          continue: async () => {
            continued.push(url);
          },
          abort: async () => {
            aborted.push(url);
          },
        },
        { url: () => url },
      );
    await call(`${fixture.url}/recaptcha`);
    await call(`${fixture.url}/favicon.ico`);
    expect(continued).toHaveLength(2);
    // The fixture's own page reaches example.invalid: the guard refuses it and fails the test.
    await expect(call("https://example.invalid/pixel.png")).rejects.toThrow(/reached example\.invalid/);
    expect(aborted).toEqual(["https://example.invalid/pixel.png"]);
  });
});
