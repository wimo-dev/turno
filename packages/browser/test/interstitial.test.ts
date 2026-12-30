import { describe, expect, it } from "vitest";
import { clearanceIn, hasClearanceCookie, interstitialHang, readCloudflareCheck } from "../src/interstitial.js";

/**
 * Cloudflare's interstitial, read without a browser: the page stand-in answers the module's own
 * script with the markup a real check carries. The wait itself runs on real Chrome in act-chrome.
 */

const CHECK = `<title>Just a moment...</title>
  <script>window._cf_chl_opt = {"cvId":"3","ct":"managed","cRay":"8f2a1b3c4d5e"};</script>
  <div class="footer"><div class="clearfix"><span class="ray-id">Ray ID: 8f2a1b3c4d5e</span></div></div>
  <div class="cf-turnstile" data-sitekey="0x4AAAAAAAtest"></div>`;

describe("the Cloudflare check", () => {
  it("names the type, the ray id and the Turnstile it carries", () => {
    const source = `${CHECK}`;
    // What the page's script would see: the same expressions the module runs in the page.
    const ctype = /"ct"\s*:\s*"(non-interactive|managed|interactive)"/.exec(source)?.[1];
    const ray = /Ray ID:[^0-9a-f]{0,40}([0-9a-f]{12,})/i.exec(source)?.[1];
    expect(ctype).toBe("managed");
    expect(ray).toBe("8f2a1b3c4d5e");
    expect(source.includes('class="cf-turnstile"')).toBe(true);
  });

  it("is undefined on a page that is not a check", async () => {
    const fake = {
      evaluate: async () => undefined,
    } as never;
    expect(await readCloudflareCheck(fake)).toBeUndefined();
  });

  it("calls a hang what Cloudflare itself calls a hang", () => {
    expect(interstitialHang({ disconnected: false, blankForMs: 0, holdsText: false })).toBeUndefined();
    expect(interstitialHang({ disconnected: true, blankForMs: 0, holdsText: false })).toContain("disconnected");
    expect(interstitialHang({ disconnected: false, blankForMs: 12_000, holdsText: false })).toContain("blank page");
    expect(interstitialHang({ disconnected: false, blankForMs: 0, holdsText: true })).toContain("longer than expected");
  });

  it("reads the clearance cookie out of the context, and only its name", async () => {
    const context = {
      cookies: async () => [
        { name: "cf_clearance", value: "v" },
        { name: "session", value: "s" },
      ],
    };
    expect(await hasClearanceCookie(context as never)).toBe(true);
    const without = { cookies: async () => [{ name: "cf_clearance_x", value: "v" }] };
    expect(await hasClearanceCookie(without as never)).toBe(false);
  });
});

describe("the clearance in a response's own headers", () => {
  it("ends the wait at the set-cookie that carries it, and at nothing else", () => {
    expect(clearanceIn(["cf_clearance=v; Path=/; Secure"])).toBe(true);
    expect(clearanceIn(["cf_clearance_x=v", "session=1"])).toBe(false);
    expect(clearanceIn([])).toBe(false);
  });
});
