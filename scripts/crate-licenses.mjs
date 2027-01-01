#!/usr/bin/env node
// The license texts of what the turno-input binaries contain, for the four release targets: the
// crates linked into turno-input, and the Rust standard library with what it links. Proc macros
// are left out: none of their code is in a binary. The release workflow attaches the result to
// each turno-input release as THIRD_PARTY_LICENSES.txt, so the texts describe the binaries they
// come with.
//   node scripts/crate-licenses.mjs [--out <file>]
// The standard library's part comes from the pinned toolchain's own sources (the rust-src
// component): its library Cargo.lock and vendored crates, resolved for `std` with every feature,
// so it is a superset of what a build links whichever std features the release used.
// Fails when a crate of turno-input declares a license scripts/allowed-licenses.mjs does not
// allow, or when any crate ships no license file. Needs cargo and the toolchain native/turno-input
// pins (it runs in CI and in the release workflow, not in pnpm check).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allowed } from "./allowed-licenses.mjs";

const crate = fileURLToPath(new URL("../native/turno-input", import.meta.url));
const TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  // The static binaries of the npm packages turno-browser-native-linux-* (release.yml).
  "x86_64-unknown-linux-musl",
  "aarch64-unknown-linux-musl",
];
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;
// The folders of the standard library's sources with license files of their own, relative to
// library/. A Rust update that adds, moves or drops one fails here until someone reads its texts
// and updates this list. It does not see a tree that enters without a literal #[path] (through
// include!, a macro or a build script), so when the pinned toolchain changes, read std's tree again.
const STD_TREES = [
  "backtrace",
  "compiler-builtins",
  "compiler-builtins/libm",
  "portable-simd",
  "portable-simd/crates/core_simd",
  "stdarch/crates/core_arch",
];
// Run in the toolchain the crate pins, also from the standard library's folder.
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(join(crate, "rust-toolchain.toml"), "utf8"))?.[1];
const run = (cmd, args, cwd = crate, env = {}) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    env: { ...process.env, RUSTUP_TOOLCHAIN: toolchain, ...env },
  });

const { out } = parseArgs({ options: { out: { type: "string" } } }).values;
const problems = [];
const rule = "=".repeat(78);
const licenseFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort();
const texts = (dir) => licenseFiles(dir).flatMap((f) => [`--- ${f} ---`, readFileSync(join(dir, f), "utf8").trimEnd()]);

/** The packages `cargo tree` reaches from `root` for the four targets, from `cargo metadata`. */
function linked(cwd, treeArgs, metaArgs, env = {}) {
  const seen = new Set();
  for (const target of TARGETS) {
    const tree = run(
      "cargo",
      ["tree", ...treeArgs, "-e", "normal,no-proc-macro", "--target", target, "--prefix", "none", "--format", "{p}"],
      cwd,
      env,
    );
    for (const line of tree.split("\n").filter(Boolean)) {
      const [name, v] = line.split(" ");
      seen.add(`${name} ${v.replace(/^v/, "")}`);
    }
  }
  const meta = JSON.parse(run("cargo", ["metadata", "--format-version", "1", ...metaArgs], cwd, env));
  const packages = meta.packages
    .filter((p) => seen.has(`${p.name} ${p.version}`))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  if (packages.length !== seen.size)
    problems.push(`cargo metadata lists ${packages.length} of the ${seen.size} crates in ${cwd}`);
  return { packages, meta };
}

const section = (title, url, body) => [rule, title, url ?? "", "", ...body].join("\n");

// turno-input's own crates.
// --frozen: the queries read what cargo already fetched (the build or `cargo fetch --locked` before
// this) and write nothing.
const own = linked(crate, ["--frozen"], ["--frozen"]);
const sections = [];
for (const p of own.packages.filter((p) => p.name !== "turno-input")) {
  if (!p.license || !allowed(p.license))
    problems.push(`${p.name} ${p.version}: license ${p.license ?? "not declared"} is not allowed`);
  const dir = dirname(p.manifest_path);
  if (!licenseFiles(dir).length) problems.push(`${p.name} ${p.version}: the crate ships no license file`);
  sections.push(section(`${p.name} ${p.version} (${p.license})`, p.repository, texts(dir)));
}

// The standard library. Its workspace declares an unstable cargo feature, which RUSTC_BOOTSTRAP
// lets this cargo read; nothing is built.
const sysroot = run("rustc", ["--print", "sysroot"]).trim();
const library = join(sysroot, "lib", "rustlib", "src", "rust", "library");
const docs = join(sysroot, "share", "doc", "rust", "licenses");
const rustTexts = ["Apache-2.0.txt", "MIT.txt", "LLVM-exception.txt"].map((f) => join(docs, f));
for (const f of rustTexts) if (!existsSync(f)) problems.push(`the toolchain has no ${f}`);
const stdSections = [];
const inTree = [];
if (!existsSync(join(library, "Cargo.lock"))) {
  problems.push(
    `the toolchain has no standard library sources: run rustup component add rust-src --toolchain ${toolchain}`,
  );
} else {
  const boot = { RUSTC_BOOTSTRAP: "1" };
  const std = linked(library, ["--frozen", "-p", "std", "--all-features"], ["--frozen", "--all-features"], boot);
  const withFiles = new Map(); // folder under library/ -> what it covers
  const add = (d, what) => withFiles.set(d, [...new Set([...(withFiles.get(d) ?? []), what])]);
  // The nearest folder from `dir` up to library/ (excluded) with license files, if any.
  const licensed = (dir) => {
    let d = dir;
    while (d.startsWith(library + sep) && !licenseFiles(d).length) d = dirname(d);
    return d.startsWith(library + sep) ? d : undefined;
  };
  const scan = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? scan(join(dir, e.name)) : e.name.endsWith(".rs") ? [join(dir, e.name)] : [],
    );
  for (const p of std.packages) {
    const dir = dirname(p.manifest_path);
    if (p.source) {
      // A vendored crates.io crate.
      if (!licenseFiles(dir).length) problems.push(`${p.name} ${p.version}: the crate ships no license file`);
      stdSections.push(section(`${p.name} ${p.version} (${p.license})`, p.repository, texts(dir)));
      continue;
    }
    // A crate of the Rust project: its own license files, if it or a folder above it has some.
    const own = licensed(dir);
    if (own) add(own, p.name);
    else inTree.push(p.name);
    // Sources it compiles in with #[path] from outside its folder (backtrace, stdarch, libm, ...).
    for (const file of existsSync(join(dir, "src")) ? scan(join(dir, "src")) : [])
      for (const m of readFileSync(file, "utf8").matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) {
        const target = resolve(dirname(file), m[1]);
        if (!existsSync(target) || !relative(dir, target).startsWith("..")) continue;
        const d = licensed(dirname(target));
        if (d) add(d, `${relative(library, d)} (compiled into ${p.name})`);
        else problems.push(`${relative(library, target)}, compiled into ${p.name}, has no license file above it`);
      }
  }
  const found = [...withFiles.keys()].map((d) => relative(library, d).split(sep).join("/"));
  for (const t of found.filter((t) => !STD_TREES.includes(t)))
    problems.push(`the standard library has a new folder with license files, ${t}: read them and add it to STD_TREES`);
  for (const t of STD_TREES.filter((t) => !found.includes(t)))
    problems.push(`the standard library no longer uses ${t}: check and remove it from STD_TREES`);
  for (const [d, names] of [...withFiles].sort())
    stdSections.push(
      section(`${relative(library, d)}: ${names.join(", ")}`, "https://github.com/rust-lang/rust", texts(d)),
    );
}

for (const p of problems) console.error(`crate licenses: ${p}`);
if (problems.length) process.exit(1);

const version = own.packages.find((p) => p.name === "turno-input").version;
const rustVersion = run("rustc", ["--version"]).trim().split(" ")[1];
const text = [
  `Third-party licenses of turno-input ${version}`,
  "",
  "The turno-input binaries contain the crates below and the Rust standard library with the crates",
  "it links. Each section names a crate, the license it declares and the license files it ships.",
  "",
  ...sections,
  "",
  rule,
  `Rust standard library ${rustVersion} (MIT OR Apache-2.0)`,
  "https://github.com/rust-lang/rust",
  "Copyrights in the Rust project are retained by their contributors.",
  `Also under these terms: ${inTree.sort().join(", ")}.`,
  "",
  ...rustTexts.flatMap((f) => [`--- ${f.split("/").pop()} ---`, readFileSync(f, "utf8").trimEnd()]),
  "",
  `The standard library's own license files and the crates it links, from the sources of Rust ${rustVersion}`,
  "(its library Cargo.lock, resolved for std with every feature, so this may list more than a binary holds):",
  "",
  ...stdSections,
  "",
].join("\n");
if (out) writeFileSync(out, text);
console.log(
  `ok  ${own.packages.length - 1} crates, the Rust standard library and ${stdSections.length} of its sections, all with license files${out ? `: ${out}` : ""}`,
);
