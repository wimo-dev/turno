import { describe, expect, it } from "vitest";
import { readRecaptchaV3, recaptchaV3Note } from "../src/recaptcha-v3.js";

/**
 * reCAPTCHA v3, read without a browser: what the page's scripts carry. The note is what the solve
 * tool answers with, and it says the browser does not mint a score token.
 */

describe("reCAPTCHA v3", () => {
  it("says a page has no widget to answer, and that no token is minted", () => {
    const note = recaptchaV3Note({ keys: ["6Lc-test"], executes: true, enterprise: false });
    expect(note).toContain("reCAPTCHA v3");
    expect(note).toContain("no widget to answer");
    expect(note).toContain("does not mint");
    expect(note).toContain("browser_request_human");
  });

  it("is undefined when the page shows no render key", async () => {
    const fake = { evaluate: async () => undefined } as never;
    expect(await readRecaptchaV3(fake)).toBeUndefined();
  });
});
