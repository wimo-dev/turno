import { join } from "node:path";
import { fakeProgram } from "./programs.js";
import type { Sandbox } from "./sandbox.js";

/** A store both the CLI and a generated test can use from separate processes. */
export function flowSecretEnv(sb: Sandbox): NodeJS.ProcessEnv {
  const helper = fakeProgram(
    sb.home,
    "fixture-store",
    `const fs = require("node:fs");
const [op, item] = process.argv.slice(2);
const path = process.env.FIXTURE_STORE;
const items = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
if (op === "get" && Object.hasOwn(items, item)) process.stdout.write(items[item]);
if (op === "set") {
  items[item] = fs.readFileSync(0, "utf8");
  fs.writeFileSync(path, JSON.stringify(items), { mode: 0o600 });
}`,
  );
  return { ...sb.env, TURNO_SECRET_STORE: `command:${helper}`, FIXTURE_STORE: join(sb.home, "fixture-store.json") };
}
