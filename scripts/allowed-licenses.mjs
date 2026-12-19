// The licenses a dependency may carry, for the npm dependencies (scripts/licenses.mjs) and the
// crates in the turno-input binaries (scripts/crate-licenses.mjs). Anything else (GPL, AGPL, LGPL,
// SSPL, UNLICENSED, unknown) fails until someone looks at it and, if it is fine, adds it here.
const ALLOWED = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
]);

/** "(MIT OR Apache-2.0)" passes when any alternative does; "A AND B" needs both. */
export function allowed(expr) {
  const clean = expr.replace(/[()]/g, "").trim();
  if (clean.includes(" OR ")) return clean.split(" OR ").some((e) => allowed(e));
  if (clean.includes(" AND ")) return clean.split(" AND ").every((e) => allowed(e));
  return ALLOWED.has(clean);
}
