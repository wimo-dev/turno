/**
 * Which captcha widgets this browser's own input may answer, per identity (identity.json
 * `captchaLocal`, format 21).
 *
 * The person decides, and only under the identity's `consent: "full"`: without it nothing here is
 * on and the browser behaves as before (`browser_solve_captcha` hands the widget to the configured
 * solver or to the person). Each internal kind is a switch of its own:
 *
 * - `turnstile`, `hcaptcha`, `friendlycaptcha`: on. These are the three turno already clicked
 *   with its own input before this key existed (Turnstile's frame, hCaptcha's frame and Friendly
 *   Captcha's button; Imperva's hCaptcha is a different search, so it starts off), and the default
 *   keeps that behavior. `fallback`
 *   lets the browser's own click answer Turnstile only when a solver is configured, so a task can
 *   answer what the click cannot: that gesture ends the challenge but does not send its token, so
 *   the solver's token is the only one that gets submitted.
 * - `friendly` in `fallback`: Friendly Captcha finished its proof of work itself on every page
 *   with a solution; nothing left to click.
 * - `recaptcha`, `imperva`, `geetest`, `perimeterx`, `recaptcha-grid`, `geetest-beta`, `datadome`,
 *   `interstitial`, `full-page`: off until the person turns one on from their own terminal, with
 *   the warning that kind prints. Only the command line writes this group.
 *
 * The local checks (`datadome`, `geetest`, `perimeterx`) are played only when their switch says
 * `on`: `fallback` has no solver step after their own gesture. For the `interstitial`, `fallback`
 * acts as `on`, since waiting out the page's check needs no solver and no pointer.
 *
 * A policy (`policy.disabled`) can turn kinds off for an identity; it never turns one on.
 */

export const CAPTCHA_LOCAL_KINDS = [
  "turnstile",
  "hcaptcha",
  "friendlycaptcha",
  "recaptcha",
  "imperva",
  "geetest",
  "perimeterx",
  "recaptcha-grid",
  "geetest-beta",
  "datadome",
  "interstitial",
  "full-page",
] as const;

export type CaptchaLocalKind = (typeof CAPTCHA_LOCAL_KINDS)[number];

/**
 * What a switch says: `fallback` acts only when a solver is configured; the three local checks
 * treat it as off and the interstitial treats it as on.
 */
const CAPTCHA_MODES = ["on", "fallback", "off"] as const;
export type CaptchaMode = (typeof CAPTCHA_MODES)[number];

export type CaptchaLocalSettings = Partial<Record<CaptchaLocalKind, CaptchaMode>>;

/** The switches a person may set, and their default when the key or the switch is absent. */
export const CAPTCHA_LOCAL_DEFAULTS: Readonly<Record<CaptchaLocalKind, CaptchaMode>> = {
  turnstile: "on",
  hcaptcha: "on",
  friendlycaptcha: "on",
  recaptcha: "off",
  imperva: "off",
  geetest: "off",
  perimeterx: "off",
  "recaptcha-grid": "off",
  "geetest-beta": "off",
  datadome: "off",
  interstitial: "off",
  "full-page": "off",
};

/** The warnings a person reads before a switch goes on, one per kind; the defaults carry none. */
export const CAPTCHA_LOCAL_WARNINGS: Readonly<Partial<Record<CaptchaLocalKind, string>>> = {
  recaptcha:
    "a click on Google's widget is logged and counted against this site's budget; if it asks for the image grid and recaptcha-grid is on with a solver that reads tiles, the grid is played, and with a solver that cannot read tiles (the task-protocol ones this package ships) the grid goes to the person",
  imperva: "the widget sits inside Imperva's frame, a search of its own; each click is logged",
  "recaptcha-grid":
    "the tiles go to the configured solver, one question per tile (its image and the prompt's label, never the page's URL or cookies); the task-protocol solvers turno-browser ships do not read tiles, so with them the grid is not played",
  geetest: "the slider is answered by dragging with this browser's own pointer, and each drag is logged",
  "geetest-beta": "this GeeTest type was tried only on demo pages",
  perimeterx: "experimental: how long the hold asks for and how its progress shows is estimated from pixels",
  datadome: "nobody has measured whether DataDome accepts a drag from this browser; each drag is logged",
  interstitial:
    "a full-page check is waited out by the browser, not by the person, and every attempt is logged with the site's reputation; fallback counts as on here, since waiting needs no solver",
  "full-page": "a full-page block page is answered by the browser, not by the person, and every attempt is logged",
};

/** The settings, with every switch present after the defaults and the policy are applied. */
export function captchaLocalModes(
  settings: CaptchaLocalSettings | undefined,
  disabled: readonly string[] = [],
): Record<CaptchaLocalKind, CaptchaMode> {
  const out = { ...CAPTCHA_LOCAL_DEFAULTS };
  if (settings) {
    for (const kind of CAPTCHA_LOCAL_KINDS) {
      const value = settings[kind];
      if (value !== undefined) out[kind] = value;
    }
  }
  // A policy turns a kind off; it never turns one on, so a kind it disables stays off.
  for (const name of disabled) {
    const kind = featureKind(name);
    if (kind) out[kind] = "off";
  }
  return out;
}

/** The policy's feature name for a kind, when it has one. */
export function featureKind(feature: string): CaptchaLocalKind | undefined {
  const name = feature.startsWith("captcha:") ? feature.slice("captcha:".length) : undefined;
  return name !== undefined && (CAPTCHA_LOCAL_KINDS as readonly string[]).includes(name)
    ? (name as CaptchaLocalKind)
    : undefined;
}

/**
 * Whether a kind may be answered by this browser's own input now: it is on (or on as a fallback)
 * and the identity's consent is full. `solverFirst` is whether a solver is configured, so a
 * `fallback` switch acts, after the browser's own click has had its turn.
 */
export function captchaLocalAllowed(
  modes: Readonly<Record<CaptchaLocalKind, CaptchaMode>>,
  kind: CaptchaLocalKind,
  consent: boolean,
  solverFirst: boolean,
): boolean {
  if (!consent) return false;
  const mode = modes[kind];
  if (mode === "on") return true;
  return mode === "fallback" && solverFirst;
}

/** Problems in a `captchaLocal` object, for `identity.json` validation: unknown kinds or modes. */
export function captchaLocalProblems(value: unknown, out: string[]): void {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    out.push("captchaLocal must be an object of kind names to on, fallback or off");
    return;
  }
  for (const [key, mode] of Object.entries(value)) {
    if (!(CAPTCHA_LOCAL_KINDS as readonly string[]).includes(key))
      out.push(`captchaLocal."${key}" is not a widget (${CAPTCHA_LOCAL_KINDS.join(", ")})`);
    else if (!(CAPTCHA_MODES as readonly string[]).includes(String(mode)))
      out.push(`captchaLocal."${key}" must be on, fallback or off`);
  }
}
