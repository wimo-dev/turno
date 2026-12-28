// Large synthetic documents for the redactor bench (redactor.mjs), in the three shapes the
// redactor and the challenge reader see: a page snapshot as a tool result carries it, a page's
// HTML, and a network listing with headers and JSON bodies. Seeded, so the same arguments give
// the same bytes on every machine. Every name, address and value is made up (example.com);
// the secrets the redactor is given appear in the documents in a few of the forms
// a page writes them in, so the bench measures replacing as well as searching.

/** A seeded pseudo-random generator (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "account order total shipping delivery address price stock item cart checkout review rating size color brand model warranty return policy support contact help search filter sort page next previous details description specification availability store pickup today tomorrow week month year customer service gift card payment method update save cancel continue back menu home profile settings notifications messages".split(
    " ",
  );
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function pick(r, list) {
  return list[Math.floor(r() * list.length)];
}
function words(r, n) {
  return Array.from({ length: n }, () => pick(r, WORDS)).join(" ");
}
function token(r, n) {
  let s = "";
  for (let i = 0; i < n; i++) s += ALNUM[Math.floor(r() * ALNUM.length)];
  return s;
}

/**
 * The secrets a bench redactor holds: vault values (matched character by character), a user
 * name (matched as a word) and `masked` cookie-like values (whole-value forms only), all made up.
 */
export function secrets(masked, seed = 7) {
  const r = rng(seed);
  return {
    vault: ["Tr0ub4dor&3 horse!", "p@ss w0rd#2026", "482913"],
    name: "alice.example",
    masked: Array.from({ length: masked }, () => token(r, 24 + Math.floor(r() * 17))),
  };
}

/** One of the forms a page or a tool writes a secret in. */
function form(r, value) {
  switch (Math.floor(r() * 4)) {
    case 0:
      return value;
    case 1:
      return encodeURIComponent(value);
    case 2:
      return JSON.stringify(value).slice(1, -1);
    default:
      return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  }
}

/** A secret to plant now and then (about one line in 2,000), or an empty string. */
function maybeSecret(r, s) {
  if (r() > 0.0005) return "";
  const all = [...s.vault, s.name, ...s.masked.slice(0, 64)];
  return ` ${form(r, pick(r, all))}`;
}

function url(r, s) {
  const params = [`q=${encodeURIComponent(words(r, 2))}`, `page=${Math.floor(r() * 40)}`];
  if (r() < 0.2) params.push(`session=${token(r, 32)}`);
  if (r() < 0.1) params.push(`utm_source=${pick(r, WORDS)}`);
  return `https://shop.example.com/${pick(r, WORDS)}/${Math.floor(r() * 100000)}?${params.join("&")}${maybeSecret(r, s).trim() ? `&ref=${encodeURIComponent(pick(r, s.masked.slice(0, 64)) ?? "x")}` : ""}`;
}

/** A page snapshot as a tool result carries it: YAML lines with roles, names, refs and links. */
function snapshotLine(r, s, ref) {
  const depth = "  ".repeat(1 + Math.floor(r() * 6));
  switch (Math.floor(r() * 6)) {
    case 0:
      return `${depth}- link "${words(r, 3)}" [ref=e${ref}] [cursor=pointer]:\n${depth}  - /url: ${url(r, s)}`;
    case 1:
      return `${depth}- button "${words(r, 2)}" [ref=e${ref}]`;
    case 2:
      return `${depth}- textbox "${words(r, 2)}" [ref=e${ref}]: ${words(r, 2)}${maybeSecret(r, s)}`;
    case 3:
      return `${depth}- heading "${words(r, 4)}" [level=${1 + Math.floor(r() * 4)}] [ref=e${ref}]`;
    case 4:
      return `${depth}- cell "$${(r() * 900).toFixed(2)}" [ref=e${ref}]`;
    default:
      return `${depth}- text: ${words(r, 8 + Math.floor(r() * 12))}${maybeSecret(r, s)}`;
  }
}

/** A page's HTML: a header, many product cards with breakpoint classes, scripts and a form. */
function htmlChunk(r, s, i) {
  const hidden = r() < 0.1 ? ' class="hidden xl:block"' : ' class="card"';
  return `<div${hidden} data-i="${i}"><a href="${url(r, s).replace(/&/g, "&amp;")}"><h3>${words(r, 4)}</h3></a><p>${words(r, 20)}${maybeSecret(r, s)}</p><span class="price">$${(r() * 900).toFixed(2)}</span><button type="button">${words(r, 2)}</button></div>\n${r() < 0.05 ? `<script>window.__d${i}=${JSON.stringify({ k: token(r, 40), v: words(r, 6) })};</script>\n` : ""}`;
}

/** A network listing entry, as browser_network_requests and browser_network_request print one. */
function networkEntry(r, s) {
  const method = pick(r, ["GET", "GET", "GET", "POST"]);
  const body = JSON.stringify({
    items: Array.from({ length: 3 + Math.floor(r() * 6) }, () => ({
      id: Math.floor(r() * 1e6),
      name: words(r, 3),
      price: Number((r() * 900).toFixed(2)),
      ...(r() < 0.1 ? { access_token: token(r, 40) } : {}),
    })),
    next: url(r, s),
  });
  const headers = [
    `content-type: application/json`,
    `user-agent: Mozilla/5.0 (X11; Linux x86_64)`,
    ...(r() < 0.3 ? [`authorization: Bearer ${token(r, 48)}`] : []),
    ...(r() < 0.3 ? [`cookie: sid=${token(r, 32)}; theme=dark; ${pick(r, ["cart", "pref"])}=${token(r, 12)}`] : []),
    ...(r() < 0.1 ? [`x-api-key: ${token(r, 32)}`] : []),
  ];
  const form =
    method === "POST" ? `\n  Request body: email=user%40example.com&password=${token(r, 14)}&remember=1` : "";
  return `[${method}] ${url(r, s)} => [200] OK\n  Request headers:\n${headers.map((h) => `    ${h}`).join("\n")}${form}\n  Response body: ${body}${maybeSecret(r, s)}\n`;
}

/** The shapes the bench knows, each a generator of one document of about `bytes` bytes. */
export const SHAPES = {
  snapshot: { note: "a page snapshot (YAML with refs and links), as a tool result carries it" },
  html: { note: "a page's HTML (cards, breakpoint classes, scripts, a sign-in form at the end)" },
  network: { note: "a network listing (requests, headers, JSON bodies)" },
};

/** A document of `shape` of about `bytes` bytes (UTF-8), the same for the same arguments. */
export function makeDoc(shape, bytes, s, seed = 1) {
  const r = rng(seed * 1009 + bytes);
  const parts = [];
  let size = 0;
  let i = 0;
  const push = (p) => {
    parts.push(p);
    size += Buffer.byteLength(p);
  };
  if (shape === "snapshot") {
    push("### Page\n- Page URL: https://shop.example.com/\n- Page Title: Shop\n### Snapshot\n```yaml\n");
    while (size < bytes) push(`${snapshotLine(r, s, i++)}\n`);
    push("```\n");
  } else if (shape === "html") {
    push(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop: ${words(r, 3)}</title><style>.hidden{display:none}@media (min-width:1280px){.xl\\:block{display:block}}</style></head><body><header><nav>${words(r, 12)}</nav></header><main>\n`,
    );
    const tail =
      '</main><form action="/login" method="post"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form></body></html>\n';
    while (size < bytes - tail.length) push(htmlChunk(r, s, i++));
    push(tail);
  } else if (shape === "network") {
    push("### Network requests\n");
    while (size < bytes) push(networkEntry(r, s));
  } else throw new Error(`unknown shape ${shape} (known: ${Object.keys(SHAPES).join(", ")})`);
  return parts.join("");
}
