// node --test apps/docs/scripts/inline-code.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { entitiesInCode, esc, splitCode } from "./lib/inline-code.mjs";

const codeParts = (s) =>
  splitCode(s)
    .filter((p) => p.code)
    .map((p) => p.text);

test("two spans with prose between: prose gets entities and the line is not flagged", () => {
  const line = esc("`a` < `b` & {c}");
  assert.equal(line, "`a` &lt; `b` &amp; &#123;c&#125;");
  assert.deepEqual(entitiesInCode(line), []);
});

test("an entity inside a code span is flagged", () => {
  assert.deepEqual(entitiesInCode("Run `set &lt;id&gt;` now."), ["Run `set &lt;id&gt;` now."]);
});

test("a double-backtick span holds a single backtick and < literally", () => {
  const input = "Use ``a`<b`` or x<y.";
  assert.deepEqual(codeParts(input), ["``a`<b``"]);
  assert.equal(esc(input), "Use ``a`<b`` or x&lt;y.");
  assert.equal(esc("``x<y`` & z"), "``x<y`` &amp; z");
  assert.deepEqual(entitiesInCode("Use ``a`&lt;b`` here."), ["Use ``a`&lt;b`` here."]);
});

test("a span closes only on a run of its own length", () => {
  assert.deepEqual(codeParts("`a``b` c<d"), ["`a``b`"]);
  assert.equal(esc("`a``b` c<d"), "`a``b` c&lt;d");
});

test("an unclosed backtick is prose", () => {
  assert.deepEqual(codeParts("a ` b < c"), []);
  assert.equal(esc("a ` b < c"), "a ` b &lt; c");
  assert.equal(esc("`x` and `` y<z"), "`x` and `` y&lt;z");
  assert.deepEqual(entitiesInCode("a ` b &lt; c"), []);
});

test("an escaped backtick opens no span", () => {
  assert.deepEqual(codeParts("\\`a < b`"), []);
  assert.equal(esc("\\`a < b`"), "\\`a &lt; b`");
});

test("a | inside code in a table cell is escaped and stays code", () => {
  assert.equal(esc("`a | b` or c|d"), "`a \\| b` or c\\|d");
  const row = `| ${esc("`a | b`")} | ${esc("x < y")} |`;
  assert.equal(row, "| `a \\| b` | x &lt; y |");
  assert.deepEqual(codeParts(row), ["`a \\| b`"]);
  assert.deepEqual(entitiesInCode(row), []);
});

test("a longer fence holding a shorter fence line stays open until its own close", () => {
  const page = ["````md", "```", "`&lt;id&gt;`", "```", "````", "`x &lt; y`"].join("\n");
  assert.deepEqual(entitiesInCode(page), ["`x &lt; y`"]);
});

test("a fence closes only on its own character", () => {
  const page = ["~~~", "```", "`&lt;id&gt;`", "~~~", "`a &amp; b`"].join("\n");
  assert.deepEqual(entitiesInCode(page), ["`a &amp; b`"]);
});

test("the parts join back into the input", () => {
  for (const s of ["", "plain", "`a` < `b`", "``a`b``", "a ` b", "\\`x`", "| `a \\| b` |"]) {
    assert.equal(
      splitCode(s)
        .map((p) => p.text)
        .join(""),
      s,
    );
  }
});
