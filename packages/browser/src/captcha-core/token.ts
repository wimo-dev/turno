/**
 * The TypeScript twin of `native/turno-captcha-core/src/token.rs`: what a solver hands back, put
 * into the parts a page reads. Both build the same `(name, value)` pairs from the same solution,
 * in the same order, and neither invents a value: a part the solution does not carry is not in
 * the list.
 */

/** One field and the value a solver gave for it. */
export interface Field {
  name: string;
  value: string;
}

/** The widget's own script writes these two: the token it solved and the answer it got. */
export function recaptchaParts(token: string, rresp: string): Field[] {
  return [
    { name: "recaptcha-token", value: token },
    { name: "rresp", value: rresp },
  ];
}

/** Turnstile's response field, with the values its script would have set beside it. */
export function turnstileParts(token: string, sitekey?: string, action?: string): Field[] {
  const out: Field[] = [{ name: "cf-turnstile-response", value: token }];
  if (sitekey) out.push({ name: "cf_chl_opt", value: sitekey });
  if (action) out.push({ name: "cf-action", value: action });
  return out;
}

/**
 * The parts the page keeps, in the solution's order: a part whose field the page does not hold is
 * dropped here and named in the second list.
 */
export function placeable(parts: Field[], hasField: (name: string) => boolean): { placed: Field[]; missing: string[] } {
  const placed: Field[] = [];
  const missing: string[] = [];
  for (const field of parts) {
    if (hasField(field.name)) placed.push(field);
    else missing.push(field.name);
  }
  return { placed, missing };
}
