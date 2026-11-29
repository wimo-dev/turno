// Read-only tasks on stable public sites, for bench:compare: no login, nothing written to a real
// site (httpbin only echoes the form it receives). A model could guess some of these answers, so
// each check also reads where the browser ended up, through the server's own evaluate tool after
// the run (`ctx.page`, not counted as a step): the answer counts only when the page it comes from
// is open. The expected answers were checked by hand on 2026-11-29.

/** What the suite reads from the page after a public task: its URL and, on httpbin, the echoed form. */
export const PAGE_PROBE =
  "() => { let form = null; try { form = JSON.parse(document.body.innerText.match(/\\{[\\s\\S]*\\}/)[0]).form ?? null; } catch {} return 'PAGE:' + btoa(unescape(encodeURIComponent(JSON.stringify({ url: location.href, form })))) + ':END'; }";

/** The `{ url, form }` a PAGE_PROBE result carries, or undefined. */
export function parseProbe(text) {
  const m = /PAGE:([A-Za-z0-9+/=]+):END/.exec(String(text ?? ""));
  if (!m) return undefined;
  try {
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
  } catch {
    return undefined;
  }
}

const norm = (s) =>
  String(s ?? "")
    .trim()
    .replace(/[.\s]+$/, "")
    .toLowerCase();

/** A read-only answer that counts only when the page it comes from is open. */
function answered(ctx, expected, urlPart) {
  if (norm(ctx.answer) !== norm(expected))
    return { ok: false, detail: `answered ${ctx.answer ?? "nothing"}, expected ${expected}` };
  const url = ctx.page?.url ?? "";
  if (!url.includes(urlPart))
    return { ok: false, detail: `answered ${ctx.answer}, but the open page is ${url || "unknown"}` };
  return { ok: true };
}

export const PUBLIC_TASKS = [
  {
    id: "wikipedia",
    public: true,
    start: "https://en.wikipedia.org/wiki/Main_Page",
    goal: "Use the site's search to find the article about the Python programming language. In what year did Python first appear? Answer with the year only.",
    title: "Search Wikipedia and read one fact from the article's infobox",
    check: (ctx) => answered(ctx, "1991", "/wiki/Python_(programming_language)"),
  },
  {
    id: "hn",
    public: true,
    start: "https://news.ycombinator.com/item?id=1",
    goal: "Open the profile of the user who submitted this story. In what year was their account created? Answer with the year only.",
    title: "Follow the submitter of Hacker News item 1 to their profile and read the year it was created",
    check: (ctx) => answered(ctx, "2006", "news.ycombinator.com/user?id=pg"),
  },
  {
    id: "github",
    public: true,
    start: "https://github.com/expressjs/express",
    goal: "Open this repository's LICENSE file. What is the earliest copyright year it lists? Answer with the year only.",
    title: "Open a file in a GitHub repository and read the earliest year in it",
    check: (ctx) => answered(ctx, "2009", "/expressjs/express/blob/"),
  },
  {
    id: "httpbin",
    public: true,
    start: "https://httpbin.org/forms/post",
    goal: "Order a large pizza with bacon and mushroom for Alice Example, telephone 555-0100, email alice@example.com, delivery time 19:30, with the delivery instruction Ring twice. Submit the order.",
    title: "Fill and submit the httpbin pizza form (text, tel, email, radio, checkboxes, time, textarea)",
    check(ctx) {
      const got = ctx.page?.form;
      const want = {
        custname: "Alice Example",
        custtel: "555-0100",
        custemail: "alice@example.com",
        size: "large",
        topping: ["bacon", "mushroom"],
        delivery: "19:30",
        comments: "Ring twice",
      };
      if (!got) return { ok: false, detail: `no httpbin response on the open page (${ctx.page?.url ?? "unknown"})` };
      const toppings = [got.topping ?? []].flat().sort();
      const same =
        Object.entries(want).every(([k, v]) => k === "topping" || norm(got[k]) === norm(v)) &&
        JSON.stringify(toppings) === JSON.stringify(want.topping);
      return same ? { ok: true } : { ok: false, detail: `httpbin received ${JSON.stringify(got)}` };
    },
  },
];
