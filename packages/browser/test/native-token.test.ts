import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { placeable, recaptchaParts, turnstileParts } from "../src/captcha-core/token.js";
import { recaptchaTokenParts, turnstileTokenParts } from "../src/native-core.js";

/**
 * A solver's solution put into the page's fields, the addon against the twin: the same pairs, in
 * the same order, and only the ones the page holds.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
interface Addon {
  recaptchaParts(token: string, rresp: string): string[];
  turnstileParts(token: string, sitekey: string | null, action: string | null): string[];
}
const addon = existsSync(file) ? (createRequire(import.meta.url)(file) as Addon) : undefined;

const split = (pairs: string[]) =>
  pairs.map((pair) => {
    const at = pair.indexOf("\u001f");
    return { name: pair.slice(0, at), value: pair.slice(at + 1) };
  });

describe.runIf(addon)("the native token parts agree with their twin", () => {
  it("builds the reCAPTCHA pair", () => {
    expect(split(addon!.recaptchaParts("tok", "answer"))).toEqual(recaptchaParts("tok", "answer"));
    expect(split(addon!.recaptchaParts("", ""))).toEqual(recaptchaParts("", ""));
  });

  it("builds the Turnstile parts, with what the solution carries", () => {
    for (const [sitekey, action] of [
      [null, null],
      ["0xkey", null],
      [null, "login"],
      ["0xkey", "login"],
      ["", ""],
    ] as const) {
      expect(split(addon!.turnstileParts("tok", sitekey, action))).toEqual(
        turnstileParts("tok", sitekey ?? undefined, action ?? undefined),
      );
    }
  });

  it("routes through the facade and drops the parts the page cannot take", () => {
    if (process.env.TURNO_BROWSER_NATIVE === "off")
      expect(recaptchaTokenParts("tok", "answer")).toEqual(recaptchaParts("tok", "answer"));
    expect(turnstileTokenParts("tok", "0xkey", "login")).toEqual(turnstileParts("tok", "0xkey", "login"));
    const { placed, missing } = placeable(recaptchaParts("tok", "answer"), (name) => name === "recaptcha-token");
    expect(placed).toEqual([{ name: "recaptcha-token", value: "tok" }]);
    expect(missing).toEqual(["rresp"]);
  });
});
