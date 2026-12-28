import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { absolutize } from "./readme-for-npm.mjs";

test("relative links become GitHub URLs, images go to raw", () => {
  const md =
    '[b](BENCHMARKS.md) ![d](docs/assets/demo.gif) <img src="docs/assets/logo-light.svg"> [x](https://a.b) [v](#vendor-terms)';
  const out = absolutize(md);
  assert.match(out, /\(https:\/\/github\.com\/wimo-dev\/turno-browser\/blob\/main\/BENCHMARKS\.md\)/);
  assert.match(
    out,
    /\(https:\/\/raw\.githubusercontent\.com\/wimo-dev\/turno-browser\/main\/docs\/assets\/demo\.gif\)/,
  );
  assert.match(
    out,
    /src="https:\/\/raw\.githubusercontent\.com\/wimo-dev\/turno-browser\/main\/docs\/assets\/logo-light\.svg"/,
  );
  assert.match(out, /\(https:\/\/a\.b\)/);
  assert.match(out, /\(#vendor-terms\)/);
});

test("turno-cli's committed READMEs carry no relative link", () => {
  for (const file of ["packages/turno/README.md", "packages/turno/README.es.md"]) {
    const md = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.equal(absolutize(md), md, `${file} has a relative link or image`);
  }
});
