import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { namesFor } from "../src/names.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

const STRAY = ["TURNO", "turno ", "1"];

it("names turno's commands only when TURNO_BROWSER_NAMES is exactly turno", () => {
  expect(namesFor({ TURNO_BROWSER_NAMES: "turno" }).identity("set", "work")).toBe("turno identity set browser:work");
  for (const value of [undefined, ...STRAY])
    expect(namesFor({ TURNO_BROWSER_NAMES: value }).identity("set", "work")).toBe("turno-browser set work");
});

/** The live view line the server logs as it starts, with `value` as TURNO_BROWSER_NAMES. */
function startLine(value: string | undefined): Promise<string> {
  const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
  const env = { ...sb.env, TURNO_BROWSER_NAMES: value };
  const server = spawn(process.execPath, [bin, "--identity", "work"], { env, stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  return new Promise((resolve, reject) => {
    server.stderr.on("data", (chunk) => {
      err += String(chunk);
      const line = /open it with: .*/.exec(err)?.[0];
      if (line) server.kill() && resolve(line);
    });
    server.on("exit", () => reject(new Error(`the server exited before its live view line:\n${err}`)));
  });
}

it("a server turno starts logs turno's commands, and any other value keeps turno-browser's", async () => {
  expect(await startLine("turno")).toBe("open it with: turno browser live work");
  for (const value of [undefined, ...STRAY])
    expect(await startLine(value)).toBe("open it with: turno-browser live work");
}, 60_000);
