import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chromeUnavailable } from "./helpers/chrome.js";

/**
 * The role-prefilter patch changes how fast a role query runs, never what it finds: the same
 * queries on the same pages, in a real Google Chrome, find the same elements with the patch and
 * without it. The pages are a table of every tag a role comes from, hand-made cases, and pages
 * drawn at random (a fixed seed) under style sheets the patch follows and ones it gives up on.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const probe = join(pkg, "test", "fixtures", "role-prefilter-probe.mjs");
const reason = chromeUnavailable();

type Query = {
  role?: string;
  /** A role= selector, instead of role and the options. */
  selector?: string;
  /** Without the patch, this query finds at least one element: the case is not vacuous. */
  finds?: boolean;
  name?: string;
  regex?: boolean;
  flags?: string;
  exact?: boolean;
  includeHidden?: boolean;
};
type ProbePage = { html: string; queries: Query[] };
type ProbeOutput = { patch: unknown[]; pages: string[][] };

const ROLES = [
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "mark",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
];

/** Every tag a role comes from, in the forms that change which role. */
const TAGS = [
  '<a href="#">a</a>',
  "<a>no href</a>",
  '<map name="m"><area href="#" alt="area"></map>',
  "<article>x</article>",
  "<aside>x</aside>",
  "<blockquote>x</blockquote>",
  "<button>x</button>",
  "<table><caption>c</caption><thead><tr><th>h</th><th>h2</th></tr></thead><tbody><tr><td>d</td><th scope=row>r</th></tr></tbody><tfoot><tr><td>f</td><td>g</td></tr></tfoot></table>",
  '<table role="grid"><tr><td>g</td></tr></table>',
  "<table><tr><th>only</th></tr></table>",
  "<code>c</code>",
  '<datalist id="dl"><option>o</option></datalist><input list="dl">',
  "<dl><dt>t</dt><dd>d</dd></dl>",
  "<del>d</del>",
  "<details><summary>s</summary>x</details>",
  "<dfn>d</dfn>",
  "<dialog open>d</dialog>",
  "<em>e</em>",
  "<fieldset><legend>l</legend></fieldset>",
  "<figure>f</figure>",
  "<footer>f</footer>",
  "<article><header>h</header><footer>f</footer></article>",
  '<form aria-label="f"></form>',
  "<form></form>",
  "<h1>1</h1><h2>2</h2><h3>3</h3><h4>4</h4><h5>5</h5><h6>6</h6>",
  "<header>h</header>",
  "<hr>",
  '<img alt="i">',
  '<img alt="">',
  '<img alt="" title="t">',
  '<img alt="" tabindex="0">',
  "<img>",
  ...[
    "text",
    "search",
    "email",
    "tel",
    "url",
    "",
    "hidden",
    "file",
    "button",
    "submit",
    "reset",
    "image",
    "checkbox",
    "radio",
    "number",
    "range",
    "color",
    "date",
    "password",
    "bogus",
  ].map((t) => `<input type="${t}">`),
  "<ins>i</ins>",
  "<ul><li>l</li></ul>",
  "<ol><li>l</li></ol>",
  "<menu><li>m</li></menu>",
  "<main>m</main>",
  "<mark>m</mark>",
  "<math><mi>x</mi></math>",
  "<meter value=1></meter>",
  "<nav>n</nav>",
  '<select><option>o</option><optgroup label="g"><option>p</option></optgroup></select>',
  "<select multiple><option>o</option></select>",
  '<select size="3"><option>o</option></select>',
  "<output>o</output>",
  "<p>p</p>",
  "<progress></progress>",
  "<search>s</search>",
  '<section aria-label="s">s</section>',
  "<section>s</section>",
  "<strong>s</strong>",
  "<sub>s</sub>",
  "<sup>s</sup>",
  '<svg width="1" height="1"></svg>',
  "<textarea></textarea>",
  "<time>t</time>",
  '<ul role="presentation"><li>l</li></ul>',
  '<table role="none"><tbody><tr><td>x</td></tr></tbody></table>',
  '<dl role="presentation"><div><dt>t</dt><dd>d</dd></div></dl>',
  '<div role="button">r</div>',
  '<span role="none presentation">x</span>',
  '<button role="presentation">focusable</button>',
  '<li role="none" aria-label="l">x</li>',
  "<li>orphan</li>",
  '<span role="BUTTON">x</span>',
  '<span role="">x</span>',
  '<p role="foo heading">x</p>',
  '<span role="bogus">x</span>',
  '<svg width="1" height="1"><a href="#"><text>t</text></a></svg>',
  '<x-custom role="link">c</x-custom>',
];

/** Cases chosen by hand: names made of hidden parts, labels, CSS content, slots and shadow trees. */
const CASES = `
<style>
  .pre::before { content: "Pre " } .post::after { content: " post" } .gone { display: none }
  .tw\\:x::before { content: "tw" } .empty::before { content: "" } #sp::after { content: "Sp" }
</style>
<button id="b1">Sa<span class="gone">X</span>ve</button>
<button>Sa<span aria-hidden="true">X</span>ve</button>
<button>Sa<span hidden>X</span>ve</button>
<button>Sa<span style="visibility:hidden">X</span>ve</button>
<button class="pre">Save</button>
<button><span class="post">Save</span></button>
<button><span class="tw:x">Save</span></button>
<button><span class="empty">Sa</span>ve</button>
<button><span id="sp">Save</span></button>
<button aria-label="Labelled">Other</button>
<button><span aria-label="Inner">Other</span> text</button>
<button title="Titled"></button>
<button><img alt="Save"> file</button>
<button><img alt="" title="t">Save</button>
<button><svg width="1" height="1" title="Icon"></svg>Save</button>
<button><svg width="1" height="1"><title>Svg title</title></svg>Save</button>
<label for="lb">From label</label><button id="lb">Save</button>
<a href="#">Read <q>more</q></a>
<a href="#">Save&shy;file</a>
<a href="#">Save&#8203;file</a>
<a href="#">  Save
   file  </a>
<a href="#">STRASSE</a><a href="#">straße</a><a href="#">ﬁle</a><a href="#">İstanbul</a>
<h2>Head<br>ing</h2>
<h3><span style="display:block">Block</span>Inline</h3>
<button style="content: 'Own'">Inline style</button>
<button><span style="content: 'Own'">Inline style child</span></button>
<div id="host"><span>light</span></div>
<script>
  const root = document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = '<style>.sh::before { content: "S" }</style><button class="sh">Shadow <slot></slot></button><a href="#" class="sh">Deep</a>';
</script>
`;

/**
 * Names a walk could get wrong: a form control inside a name gives its value, not its aria-label;
 * a closed shadow tree's :host and ::slotted() rules give content to its host and the host's
 * children, from style sheets no page script can read.
 */
const REGRESSIONS = `
<h2><input aria-label="Quantity" value="42"></h2>
<h2>Total <input aria-label="Quantity" value="43"> items</h2>
<h3><select aria-label="Pick"><option>Red</option><option selected>Blue</option></select></h3>
<h4><meter aria-label="Level" value="7" min="0" max="10"></meter> level</h4>
<button><textarea aria-label="Note">Typed</textarea></button>
<h2 id="closed-host"></h2>
<div id="closed-slots"><button>Go</button><a href="#">There</a></div>
<p id="closed-p"><button>Inner</button></p>
<script>
  document.getElementById("closed-host").attachShadow({ mode: "closed" }).innerHTML =
    '<style>:host::before { content: "Prefix" }</style><slot></slot>';
  document.getElementById("closed-slots").attachShadow({ mode: "closed" }).innerHTML =
    '<style>::slotted(button)::before { content: "Pre " } ::slotted(a)::after { content: " now" }</style><slot></slot>';
  document.getElementById("closed-p").attachShadow({ mode: "closed" }).innerHTML =
    '<style>:host::after { content: "Tail" } ::slotted(*)::before { content: "Slot " }</style><slot></slot>';
</script>
`;

/** [role, name, whether it finds an element without the patch, where that is certain]. */
const REGRESSION_QUERIES: Array<[string, string, boolean]> = [
  ["heading", "42", true],
  ["heading", "Total 43 items", true],
  ["heading", "Blue", true],
  ["heading", "7 level", true],
  ["button", "Typed", true],
  ["heading", "Prefix", true],
  // Whether ::slotted() takes ::before and ::after depends on the Chrome release: compared only.
  ["button", "Pre Go", false],
  ["link", "There now", false],
  ["button", "Slot Inner", false],
  ["button", "Go", false],
  ["button", "Inner", false],
];

const CASE_NAMES = [
  "Save",
  "save",
  "Sa",
  "ve",
  "SaXve",
  "X",
  "Pre",
  "Pre Save",
  "Save post",
  "post",
  "tw",
  "twSave",
  "Sp",
  "SaveSp",
  "Labelled",
  "Other",
  "Inner",
  "Inner text",
  "Titled",
  "Save file",
  "file",
  "t",
  "Icon",
  "IconSave",
  "Svg title",
  "From label",
  "Read",
  "Read more",
  "more",
  "Savefile",
  "Save file",
  "STRASSE",
  "strasse",
  "straße",
  "STRASSE",
  "file",
  "FILE",
  "İstanbul",
  "istanbul",
  "Head",
  "Heading",
  "Head ing",
  "Block",
  "BlockInline",
  "Block Inline",
  "Own",
  "Inline style",
  "Inline style child",
  "Shadow",
  "Shadow light",
  "S",
  "SShadow",
  "Deep",
  "SDeep",
  "light",
];

/** A small seeded generator (mulberry32), so a failure can be replayed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["Save", "save", "Open", "file", "Item", "12", "Ünïcode", "straße", "ﬁle", "Delete", "row", "Go"];
const CSS_TEXT = ["Pre ", " post", "★", "Sp", "tw", "[", "]", "mq", "G", "Own", "N"];
const CLASSES = ["pre", "post", "star", "empty", "block", "ib", "none", "vh", "tw:x", "mq", "", "", ""];

/** Style sheets the patch follows, and others (after the first) that make it look up every element. */
const STYLES = [
  "",
  "[data-g]::before { content: 'G' }",
  ".own { content: 'Own' }",
  "@keyframes k { from { color: red } } .anim { animation: k 1s }",
  ".nest { & .in::before { content: 'N' } }",
  // Paused at its first frame, so the content it gives does not change between the two runs.
  "@keyframes kc { from { content: 'A' } to { content: 'B' } } .ac::before { content: 'x'; animation: kc 1s paused }",
];
const BASE_STYLE = `
  .pre::before { content: "Pre " } .post::after { content: " post" } .star::before { content: "\\2605" }
  .empty::before, .empty::after { content: "" } #sp::after { content: "Sp" }
  b::before { content: "[" } b::after { content: "]" } .tw\\:x::before { content: "tw" }
  .block { display: block } .ib { display: inline-block } .none { display: none } .vh { visibility: hidden }
  @media (min-width: 1px) { .mq::after { content: "mq" } }
  @supports (display: grid) { @layer base { span.star::after { content: "" } } }
`;

function randomPage(seed: number, style: string, quirks: boolean): ProbePage {
  const r = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
  const texts: string[] = [];
  const word = () => {
    const w = pick(WORDS);
    const cased = r() < 0.2 ? w.toUpperCase() : r() < 0.2 ? w.toLowerCase() : w;
    texts.push(cased);
    return r() < 0.1 ? `${cased.slice(0, 2)}${pick(["\u00ad", "\u200b", " ", "\n  "])}${cased.slice(2)}` : cased;
  };
  const inline = (depth: number): string => {
    const parts: string[] = [];
    const count = 1 + Math.floor(r() * 3);
    for (let i = 0; i < count; i++) {
      const c = depth > 2 ? 0 : r();
      const cls = pick(CLASSES);
      const attr = cls ? ` class="${cls}"` : "";
      if (c < 0.35) parts.push(word());
      else if (c < 0.5) parts.push(`<span${attr}>${inline(depth + 1)}</span>`);
      else if (c < 0.55) parts.push(`<b>${inline(depth + 1)}</b>`);
      else if (c < 0.6) parts.push(`<span aria-hidden="true">${word()}</span>`);
      else if (c < 0.63) parts.push(`<span hidden>${word()}</span>`);
      else if (c < 0.67) parts.push(`<img alt="${r() < 0.5 ? word() : ""}"${r() < 0.3 ? ' title="Tt"' : ""}>`);
      else if (c < 0.7) parts.push(`<svg width="1" height="1"${r() < 0.5 ? ' title="Icon"' : ""}></svg>`);
      else if (c < 0.73) parts.push(`<span aria-label="${word()}">${word()}</span>`);
      else if (c < 0.75) parts.push(`<span title="Tip">${word()}</span>`);
      else if (c < 0.78) parts.push("<br>");
      else if (c < 0.8) parts.push(`<q>${word()}</q>`);
      else if (c < 0.83) parts.push(`<em${attr}>${inline(depth + 1)}</em>`);
      else if (c < 0.86) parts.push(`<span data-g="1">${word()}</span>`);
      else if (c < 0.88) parts.push(`<span class="own">${word()}</span>`);
      else if (c < 0.9) parts.push(`<span class="nest"><span class="in">${word()}</span></span>`);
      else if (c < 0.92) parts.push(`<span class="ac">${word()}</span>`);
      else if (c < 0.94) parts.push(`<span id="sp">${word()}</span>`);
      else if (c < 0.96) parts.push(`<code>${word()}</code>`);
      else parts.push(`<div class="ib">${inline(depth + 1)}</div>`);
      if (r() < 0.3) parts.push(" ");
    }
    return parts.join("");
  };
  const targets: string[] = [];
  for (let i = 0; i < 40; i++) {
    const c = r();
    const cls = pick(CLASSES);
    const attr = cls ? ` class="${cls}"` : "";
    if (c < 0.3) targets.push(`<button${attr}>${inline(0)}</button>`);
    else if (c < 0.5) targets.push(`<a href="#"${attr}>${inline(0)}</a>`);
    else if (c < 0.6) targets.push(`<h2${attr}>${inline(0)}</h2>`);
    else if (c < 0.75)
      targets.push(
        `<table><tr><th>${inline(0)}</th><td${attr}>${inline(0)}</td></tr><tr><td>${inline(0)}</td><td>${word()}</td></tr></table>`,
      );
    else if (c < 0.8) targets.push(`<div role="button">${inline(0)}</div>`);
    else if (c < 0.85) targets.push(`<button aria-label="${word()}">${inline(0)}</button>`);
    else if (c < 0.9) targets.push(`<a href="#" title="Tip">${inline(0)}</a>`);
    else if (c < 0.95) targets.push(`<ul><li><a href="#">${inline(0)}</a></li></ul>`);
    else targets.push(`<p>${inline(0)} <button>${inline(0)}</button></p>`);
  }
  const html = `${quirks ? "" : "<!doctype html>"}<style>${BASE_STYLE}${style}</style>${targets.join("\n")}`;
  const queries: Query[] = [];
  for (let i = 0; i < 120; i++) {
    const role = pick(["button", "link", "heading", "cell", "columnheader", "row", "img", "rowheader", "listitem"]);
    const q: Query = { role };
    const c = r();
    if (c < 0.1) {
      // no name
    } else if (c < 0.45) {
      const t = pick(texts);
      const start = Math.floor(r() * t.length);
      q.name = t.slice(start, start + 1 + Math.floor(r() * t.length));
    } else if (c < 0.6) {
      q.name = `${pick(texts)}${pick([" ", ""])}${pick(texts)}`;
    } else if (c < 0.72) {
      q.name = r() < 0.5 ? `${pick(CSS_TEXT)}${pick(texts)}` : `${pick(texts)}${pick(CSS_TEXT)}`;
    } else if (c < 0.9) {
      q.name = pick(texts).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      q.regex = true;
      q.flags = pick(["", "i", "i", "m", "u"]);
      if (r() < 0.2) q.name = `${q.name.slice(0, 1)}.${q.name.slice(2)}`;
    } else if (c < 0.95) {
      q.name = r() < 0.5 ? pick(texts).toUpperCase() : pick(texts).toLowerCase();
    } else {
      q.name = "zzz";
    }
    if (q.name !== undefined && !q.regex && r() < 0.4) q.exact = r() < 0.5;
    if (r() < 0.1) q.includeHidden = true;
    queries.push(q);
  }
  return { html, queries };
}

function pagesToProbe(): ProbePage[] {
  const pages: ProbePage[] = [
    { html: `<!doctype html>${TAGS.join("\n")}`, queries: ROLES.map((role) => ({ role })) },
    {
      html: `<!doctype html>${CASES}`,
      queries: ["button", "link", "heading"].flatMap((role) =>
        CASE_NAMES.flatMap((name) => [
          { role, name },
          { role, name, exact: true },
          { role, name: name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), regex: true, flags: "i" },
          { role, name, includeHidden: true },
        ]),
      ),
    },
  ];
  pages.push({
    html: `<!doctype html>${REGRESSIONS}`,
    queries: [
      ...REGRESSION_QUERIES.flatMap(([role, name, finds]) => [
        { role, name, finds },
        { role, name, exact: true, finds },
        { role, name, includeHidden: true, finds },
        { selector: `role=${role}[name=${JSON.stringify(name)}]`, finds },
        { selector: `role=${role}[name=${JSON.stringify(name)}][include-hidden=true]`, finds },
      ]),
      ...["Quantity", "Pick", "Level", "Note", "Red"].flatMap((name) =>
        ["heading", "button"].map((role) => ({ role, name, includeHidden: true })),
      ),
    ],
  });
  STYLES.forEach((style, i) => {
    pages.push(randomPage(1000 + i, style, false));
    pages.push(randomPage(2000 + i, style, i === 0));
  });
  return pages;
}

function run(input: string, patched: boolean): ProbeOutput {
  // A HOME and XDG folders of its own, for what Chrome writes there (profile, font cache, NSS).
  const home = mkdtempSync(join(tmpdir(), "turno-role-prefilter-home-"));
  try {
    const out = execFileSync(process.execPath, [probe, join(pkg, "dist"), input], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        PROBE_PATCHED: patched ? "1" : "0",
      },
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(out) as ProbeOutput;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(reason !== undefined)(reason ? `role prefilter (skipped: ${reason})` : "role prefilter", () => {
  it("finds the same elements with the patch as without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-role-prefilter-"));
    try {
      const input = join(dir, "pages.json");
      const pages = pagesToProbe();
      writeFileSync(input, JSON.stringify({ pages }));
      const plain = run(input, false);
      const patched = run(input, true);
      expect(plain.patch).toEqual([]);
      expect(patched.patch).toEqual([{ id: "role-prefilter", applied: true }]);
      pages.forEach((page, p) => {
        page.queries.forEach((q, i) => {
          expect(patched.pages[p]![i], `page ${p}, query ${JSON.stringify(q)}`).toBe(plain.pages[p]![i]);
          if (q.finds) expect(plain.pages[p]![i], `page ${p}, query ${JSON.stringify(q)}`).not.toMatch(/^#/);
        });
      });
      // Not a comparison of empty results: most pages find something for many of their queries.
      const found = plain.pages.flat().filter((r) => !r.startsWith("#")).length;
      expect(found).toBeGreaterThan(plain.pages.flat().length / 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});
