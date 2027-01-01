#!/usr/bin/env node
// Builds the native addon of this checkout (turno-captcha-core behind napi) for the machine
// running it, and puts it where Node loads it by name: node_modules/.cache/turno-native/
// turno-native.node. The tests (test/native-plan.test.ts) load that copy; a release stages the
// same file into turno-browser-native-<target> instead (release.yml, native-dist.mjs), with its
// digest in turno-browser's dist/native.json.
//
//   node scripts/native-build.mjs
//
// Needs a Rust toolchain of the channel native/rust-toolchain.toml pins. Not part of pnpm check:
// the native job of CI builds it before the oracle runs.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// The reader of every `#[napi(object)]` is generated in this crate, and a build tool that keeps
// older object files keeps the older reader without a word: `touch` the source so the crate is
// always built here, then build it with the crates it links.
execFileSync("touch", [join(root, "native", "turno-native", "src", "lib.rs")]);
execFileSync("cargo", ["build", "--locked", "--release", "-p", "turno-native"], {
  cwd: join(root, "native"),
  stdio: "inherit",
});
const file =
  process.platform === "darwin"
    ? "libturno_native.dylib"
    : process.platform === "win32"
      ? "turno_native.dll"
      : "libturno_native.so";
const out = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
mkdirSync(dirname(out), { recursive: true });
copyFileSync(join(root, "native", "target", "release", file), out);
console.log(`native addon: ${out}`);
