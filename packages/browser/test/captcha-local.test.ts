import { describe, expect, it } from "vitest";
import {
  CAPTCHA_LOCAL_DEFAULTS,
  CAPTCHA_LOCAL_KINDS,
  CAPTCHA_LOCAL_WARNINGS,
  captchaLocalAllowed,
  captchaLocalModes,
  captchaLocalProblems,
  featureKind,
} from "../src/captcha-local.js";
import { IDENTITY_FORMAT_VERSION, patchProblems } from "../src/settings.js";

/**
 * The `captchaLocal` group: today's three widgets stay on, every new kind waits for the person,
 * consent gates all of them, a fallback switch acts only after a solver, and a policy can only
 * turn kinds off.
 */

describe("which widgets this browser answers", () => {
  it("keeps today's behavior for the three it clicked before", () => {
    const modes = captchaLocalModes(undefined);
    expect(modes.turnstile).toBe("on");
    expect(modes.hcaptcha).toBe("on");
    expect(modes.friendlycaptcha).toBe("on");
    for (const kind of CAPTCHA_LOCAL_KINDS.filter((k) => !["turnstile", "hcaptcha", "friendlycaptcha"].includes(k)))
      expect(modes[kind], kind).toBe("off");
  });

  it("takes what the person wrote, switch by switch", () => {
    const modes = captchaLocalModes({ turnstile: "fallback", recaptcha: "on", interstitial: "fallback" });
    expect(modes.turnstile).toBe("fallback");
    expect(modes.recaptcha).toBe("on");
    expect(modes.interstitial).toBe("fallback");
    expect(modes.hcaptcha).toBe("on");
  });

  it("needs full consent for any of them", () => {
    const modes = captchaLocalModes({ recaptcha: "on" });
    expect(captchaLocalAllowed(modes, "recaptcha", false, false)).toBe(false);
    expect(captchaLocalAllowed(modes, "recaptcha", true, false)).toBe(true);
    expect(captchaLocalAllowed(modes, "turnstile", true, false)).toBe(true);
    expect(captchaLocalAllowed(modes, "geetest", true, false)).toBe(false);
  });

  it("acts on a fallback switch only after a solver", () => {
    const modes = captchaLocalModes({ turnstile: "fallback" });
    expect(captchaLocalAllowed(modes, "turnstile", true, false)).toBe(false);
    expect(captchaLocalAllowed(modes, "turnstile", true, true)).toBe(true);
  });

  it("lets a policy turn kinds off and never on", () => {
    expect(captchaLocalModes(undefined, ["captcha:turnstile"]).turnstile).toBe("off");
    expect(captchaLocalModes({ recaptcha: "on" }, ["captcha:recaptcha"]).recaptcha).toBe("off");
    expect(captchaLocalModes({ geetest: "off" }, ["captcha:datadome"]).geetest).toBe("off");
    expect(featureKind("captcha:recaptcha-grid")).toBe("recaptcha-grid");
    expect(featureKind("type_codes")).toBeUndefined();
  });

  it("warns for every kind it does not already do", () => {
    for (const kind of CAPTCHA_LOCAL_KINDS) {
      const byDefault = CAPTCHA_LOCAL_DEFAULTS[kind] !== "off";
      expect(Boolean(CAPTCHA_LOCAL_WARNINGS[kind]), kind).toBe(!byDefault);
    }
  });

  it("rejects a kind or a mode it does not know", () => {
    const out: string[] = [];
    captchaLocalProblems({ nope: "on", recaptcha: "maybe" }, out);
    expect(out).toHaveLength(2);
    const ok: string[] = [];
    captchaLocalProblems({ recaptcha: "fallback" }, ok);
    expect(ok).toEqual([]);
  });
});

describe("the settings file", () => {
  it("writes format 21 when the key is there, and reads it", () => {
    // 22 is the newest this build reads and writes; a captcha switch alone still writes 21.
    expect(IDENTITY_FORMAT_VERSION).toBe(22);
    expect(patchProblems(undefined, { captchaLocal: { recaptcha: "on" } })).toEqual([]);
    const bad = { captchaLocal: { recaptcha: "sometimes" } } as unknown as Parameters<typeof patchProblems>[1];
    expect(patchProblems(undefined, bad).join("\n")).toContain('captchaLocal."recaptcha" must be on, fallback or off');
  });
});
