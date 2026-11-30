#!/usr/bin/env node
// Fail when the workspace resolves zod below 4.6.6 (GHSA-mrhx-c7xc-m3w5).
//   node scripts/zod-floor.mjs [lockfile]   default: the root pnpm-lock.yaml
//
// CI's dependency review allows that advisory for the whole repository, because public-browser,
// a server bench:compare measures, needs zod 3 and has no fixed release. Its lockfile
// (bench/browser/compare/pnpm-lock.yaml) is not part of the workspace. This check keeps the
// advisory covered for everything the workspace installs and ships, so the allowance cannot hide
// a regression there. Remove it together with the allowance in ci.yml.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FLOOR = [4, 6, 6];
const file = process.argv[2] ?? join(new URL("..", import.meta.url).pathname, "pnpm-lock.yaml");
const text = readFileSync(file, "utf8");

// Every resolved zod version: package keys (`zod@4.6.7:`) and peers in snapshot keys
// (`(zod@4.6.7)`); `zod-to-json-schema@...` is another package and does not match.
const versions = new Set([...text.matchAll(/(?<![\w-])zod@(\d+)\.(\d+)\.(\d+)/g)].map((m) => m.slice(1, 4).join(".")));
const below = [...versions].filter((v) => {
  const p = v.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (p[i] !== FLOOR[i]) return p[i] < FLOOR[i];
  return false;
});

if (below.length) {
  console.error(
    `zod-floor: ${file} resolves zod ${below.join(", ")}, below ${FLOOR.join(".")} (GHSA-mrhx-c7xc-m3w5); update it`,
  );
  process.exit(1);
}
console.log(`ok  zod ${[...versions].join(", ") || "not used"}, none below ${FLOOR.join(".")}`);
