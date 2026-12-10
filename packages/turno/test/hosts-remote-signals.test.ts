import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/core/config.js";
import { resolveHost, runRemote } from "../src/core/remote.js";
import { installFakeRemote } from "./helpers/hosts.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** How many SIGINT listeners turno had each time it spawned ssh. */
const atSpawn = vi.hoisted(() => [] as number[]);

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  const spawn = (...args: unknown[]): unknown => {
    if (args[0] === "ssh") atSpawn.push(process.listenerCount("SIGINT"));
    return (real.spawn as (...a: unknown[]) => unknown)(...args);
  };
  return { ...real, spawn };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  installFakeRemote(sb);
});
afterEach(() => sb.cleanup());

// ssh runs in its own process group, out of reach of a terminal's Ctrl-C. A signal that lands right
// after the spawn, before turno listens, would end turno by its default action and leave ssh running.
it("listens for a stop signal before it spawns ssh, and stops listening once the call ends", async () => {
  const host = resolveHost("devbox", parseConfig('[hosts.devbox]\nssh = "devbox"\n', "config.toml", sb.env));
  const before = process.listenerCount("SIGINT");
  const result = await runRemote(host, "true", { env: { ...sb.env, FAKE_SSH: "healthy" } });
  expect(result.reach).toBe("yes");
  expect(atSpawn).toEqual([before + 1]);
  expect(process.listenerCount("SIGINT")).toBe(before);
});
