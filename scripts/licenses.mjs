#!/usr/bin/env node
// Check the licenses of every production dependency and write THIRD_PARTY_NOTICES.md.
//   node scripts/licenses.mjs           fail if a dependency has a denied or unknown license,
//                                       or if THIRD_PARTY_NOTICES.md is out of date
//   node scripts/licenses.mjs --write   regenerate THIRD_PARTY_NOTICES.md
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowed } from "./allowed-licenses.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const FILE = join(root, "THIRD_PARTY_NOTICES.md");
const OWN = new Set(["turno", "turno-cli", "turno-browser", "turno-fonts"]);

/** Other products' logos and marks on the sites: name, file, owner. Keep in step with REUSE.toml. */
const LOGOS = "apps/docs/public/browser/logos";
const INLINE = "apps/docs/components/browser-landing/marks-data.ts";
const HEADER = "apps/docs/components/site/github-mark.ts";
const CLI_HEADER = "apps/cli-site/lib/layout.shared.tsx";
const MARKS = [
  ["Antigravity (for Antigravity CLI)", `${LOGOS}/antigravity.png`, "Google LLC"],
  ["Brave", `${LOGOS}/brave.png`, "Brave Software, Inc."],
  ["Browser Use", `${LOGOS}/browser-use.png`, "Browser Use"],
  ["Browserbase (also for Stagehand)", `${LOGOS}/browserbase.png`, "Browserbase, Inc."],
  ["Chrome", `${LOGOS}/chrome.png`, "Google LLC"],
  ["Chrome DevTools", `${LOGOS}/chrome-devtools.png`, "Google LLC"],
  ["Claude", INLINE, "Anthropic, PBC"],
  ["Cursor", INLINE, "Anysphere, Inc."],
  ["Edge", `${LOGOS}/edge.png`, "Microsoft Corporation"],
  ["Gemini", INLINE, "Google LLC"],
  ["GitHub", HEADER, "GitHub, Inc."],
  ["GitHub", CLI_HEADER, "GitHub, Inc."],
  ["GitHub Copilot", INLINE, "GitHub, Inc."],
  ["Lightpanda", `${LOGOS}/lightpanda.png`, "Lightpanda (Selecy SAS)"],
  ["OpenAI (for Codex)", `${LOGOS}/openai.png`, "OpenAI"],
  ["Playwright", `${LOGOS}/playwright.png`, "Microsoft Corporation"],
  ["Steel", `${LOGOS}/steel.png`, "Steel"],
  ["Vercel (for agent-browser)", `${LOGOS}/vercel-labs.png`, "Vercel, Inc."],
];

// The workspace root has no production dependencies of its own: newer pnpm lists only the root without --recursive.
const out = execFileSync("pnpm", ["licenses", "list", "--prod", "--json", "--recursive"], {
  cwd: root,
  encoding: "utf8",
});
const byLicense = JSON.parse(out.slice(out.indexOf("{")));
const deps = [];
for (const [license, list] of Object.entries(byLicense)) {
  for (const d of list) {
    if (OWN.has(d.name)) continue;
    deps.push({ name: d.name, versions: d.versions, license, homepage: d.homepage ?? "", author: d.author ?? "" });
  }
}
deps.sort((a, b) => a.name.localeCompare(b.name));
if (!deps.length)
  throw new Error("pnpm licenses list found no production dependencies: check how the workspace is listed");

const denied = deps.filter((d) => !allowed(d.license));

/**
 * The crates of the captcha core and their licenses, read from `cargo metadata` (what the optional
 * addon links, with the license each crate declares). Without cargo, or when the moved lockfile
 * changed, the table already written is kept.
 */
function coreCrates() {
  const manifest = join(root, "native", "Cargo.toml");
  if (!existsSync(manifest)) return [];
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--manifest-path", manifest, "--format-version", "1", "--locked"], {
        encoding: "utf8",
        maxBuffer: 64 << 20,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    return meta.packages
      .map((p) => ({
        name: p.name,
        version: p.version,
        // Cargo writes a choice as `A OR B`; an `/` means the same in some crates.
        license: p.license ? p.license.replaceAll("/", " OR ") : "NOASSERTION",
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  } catch {
    return [];
  }
}

// The crate texts are written by `crate-licenses.mjs --addon`, which runs where cargo does, so the
// pnpm check sees the table here only when someone recorded it with `--native`.
/** The crate rows a file already holds: the block that follows the crate table's header. */
const crateRows = (text) => {
  const at = text.indexOf("| Crate | Version | License |");
  if (at < 0) return [];
  const rows = [];
  for (const line of text.slice(at).split("\n").slice(2)) {
    // The table ends at the first line that is not one of its rows.
    if (!line.startsWith("| ")) break;
    rows.push(line);
  }
  return rows;
};
const recorded = () => (existsSync(FILE) ? crateRows(readFileSync(FILE, "utf8")) : []);
const read = process.argv.includes("--native") ? coreCrates() : [];
const nativeCrates = (read.length > 0 ? read : []).length
  ? read.map((c) => `| ${c.name} | ${c.version} | ${c.license ?? "NOASSERTION"} |`)
  : recorded();

const lines = [
  "# Third-party notices",
  "",
  "turno is under the Apache License 2.0 (see `LICENSE` and `NOTICE`). Its npm packages do not",
  "bundle their dependencies: npm installs each one from the registry with its own license file.",
  "This list is generated by `node scripts/licenses.mjs --write` from `pnpm licenses list --prod`.",
  "",
  "The fonts in `packages/fonts` are bundled; their licenses and attributions are in",
  "`packages/fonts/LICENSE.txt`.",
  "",
  "The side panel bundles Geist 1.9.2 (`packages/browser/extension/Geist-Variable.woff2`),",
  "copyright 2023 Vercel, in collaboration with basement.studio, under the SIL Open Font",
  "License 1.1 (`Geist-LICENSE.txt` beside the font).",
  "",
  "The turno browser site sets its titles in Host Grotesk 1.002 and its social cards draw with it",
  "(`apps/docs/app/og/_fonts`), copyright 2023 The Host Grotesk Project Authors",
  "(https://github.com/Element-Type/HostGrotesk), under the SIL Open Font License 1.1 (`OFL.txt`",
  "beside the fonts).",
  "",
  "The static turno-input helper and the optional turno-native.node redactor share the npm packages",
  "`turno-browser-native-linux-x64` and `turno-browser-native-linux-arm64`, each with its own",
  "`THIRD_PARTY_LICENSES.txt`: the license texts of the Rust standard library and of every crate",
  "linked into the binaries, written by `node scripts/crate-licenses.mjs` at release time.",
  "",
  ...(nativeCrates.length
    ? [
        "The crates linked into the native helpers, and the texts that had to be kept. Refresh this",
        "list with `node scripts/licenses.mjs --native --write`.",
        "",
        "| Crate | Version | License |",
        "|---|---|---|",
        ...nativeCrates,
        "",
      ]
    : []),
  "## Logos and marks of other products",
  "",
  "The turno browser site and the diagrams of its browser docs show the logos and marks of the",
  "products they name: the agents it works with, the driver, the browsers it drives and the projects",
  "its comparison lists. They are the files in `apps/docs/public/browser/logos/` and the drawings in",
  "`apps/docs/components/browser-landing/marks-data.ts` (their path data, drawn by `marks.tsx`). The",
  "header of that site also draws the GitHub mark on its link to the repository, from the path data",
  "in `apps/docs/components/site/github-mark.ts` (the `mark-github-16` icon of primer/octicons,",
  "unmodified). The header of the turno CLI site shows the GitHub mark on the same link: Fumadocs'",
  "layout (`fumadocs-ui`, a dependency of that site) draws it for the `githubUrl` set in",
  "`apps/cli-site/lib/layout.shared.tsx`, and the repository holds no copy of it. The README shows nine",
  "of them in `docs/assets/readme/works-with.webp`, made from those logo files and from the path data in",
  "`docs/assets/readme/marks.svg`. Each is a trademark",
  "of its owner, shown only to identify the product the page names or the repository it links to,",
  "and is not covered by this project's license (`LicenseRef-Trademarks` in `REUSE.toml`, text in",
  "`LICENSES/LicenseRef-Trademarks.txt`).",
  "",
  "| Mark | Where | Owner |",
  "|---|---|---|",
  ...MARKS.map(([mark, where, owner]) => `| ${mark} | \`${where}\` | ${owner} |`),
  "",
  "## Pictures of contributors",
  "",
  "`apps/docs/public/contributors` holds copies of contributors' GitHub profile pictures, shown on the",
  "release pages to credit them. They are not covered by the project's license",
  "(`LicenseRef-Contributor-Pictures` in `REUSE.toml`, text in",
  "`LICENSES/LicenseRef-Contributor-Pictures.txt`).",
  "",
  "## npm dependencies",
  "",
  "| Package | Version | License | Homepage |",
  "|---|---|---|---|",
  ...deps.map((d) => `| ${d.name} | ${d.versions.join(", ")} | ${d.license} | ${d.homepage} |`),
  "",
];
const text = lines.join("\n");

if (process.argv.includes("--write")) {
  writeFileSync(FILE, text);
  console.log(`wrote ${deps.length} dependencies to THIRD_PARTY_NOTICES.md`);
} else {
  let current = "";
  try {
    current = readFileSync(FILE, "utf8");
  } catch {}
  if (current !== text) {
    console.error("THIRD_PARTY_NOTICES.md is out of date: run node scripts/licenses.mjs --write");
    process.exitCode = 1;
  }
}
for (const d of denied) console.error(`license not allowed: ${d.name}@${d.versions.join(",")} (${d.license})`);
if (denied.length) process.exitCode = 1;
else console.log(`ok  ${deps.length} production dependencies, all with allowed licenses`);
