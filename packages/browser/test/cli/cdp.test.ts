import { Server } from "node:net";
import { expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.js";
import { addIdentity } from "../../src/identities.js";
import { serveEndpointControl } from "../../src/cdp-state.js";
import { acquireRuntimeLock } from "../../src/runtime-lock.js";
import { readIdentitySettings } from "../../src/settings.js";
import { sandbox } from "../helpers/sandbox.js";
import { fakeIo } from "./helpers.js";

it("refuses both CDP entry points and opens no listener with the option off", async () => {
  const sb = sandbox();
  const listen = vi.spyOn(Server.prototype, "listen");
  try {
    addIdentity("work", sb.env);
    for (const args of [
      ["cdp", "work", "--yes"],
      ["set", "work", "--cdp=allow"],
    ]) {
      const io = fakeIo(sb.env);
      expect(await main(args, io)).not.toBe(0);
      expect(io.errors.join("\n")).toContain("CDP endpoints are off. Set TURNO_BROWSER_EXPERIMENTAL_CDP=1.");
    }
    const help = fakeIo(sb.env);
    expect(await main(["--help"], help)).toBe(0);
    expect(await main(["set", "--help"], help)).toBe(0);
    expect(help.lines.join("\n")).not.toMatch(/\bturno-browser cdp\b|--cdp(?:[ =]|$)/m);
    expect(listen).not.toHaveBeenCalled();
  } finally {
    listen.mockRestore();
    sb.cleanup();
  }
});

it("records the off setting only when enabled and refuses to launch a program when consent is off", async () => {
  const sb = sandbox();
  const listen = vi.spyOn(Server.prototype, "listen");
  try {
    sb.env.TURNO_BROWSER_EXPERIMENTAL_CDP = "1";
    addIdentity("work", sb.env);
    const io = fakeIo(sb.env);
    expect(await main(["set", "work", "--cdp", "off"], io)).toBe(0);
    expect(readIdentitySettings("work", sb.env)).toMatchObject({ cdp: false, version: 21 });
    expect(await main(["cdp", "work", "--yes", "--", process.execPath, "-e", "process.exit(0)"], io)).not.toBe(0);
    expect(io.errors.join("\n")).toContain('CDP is off for "work".');
    expect(listen).not.toHaveBeenCalled();
    expect(await main(["set", "work", "--cdp", "ask"], io)).toBe(0);
    expect(readIdentitySettings("work", sb.env)?.cdp).toBeUndefined();
  } finally {
    listen.mockRestore();
    sb.cleanup();
  }
});

it("closes a live endpoint using its local control socket", async () => {
  const sb = sandbox();
  sb.env.TURNO_BROWSER_EXPERIMENTAL_CDP = "1";
  addIdentity("work", sb.env);
  const lock = acquireRuntimeLock("work", sb.env, { holder: "cdp" });
  const stopped = vi.fn();
  let close: (() => void) | undefined;
  try {
    close = await serveEndpointControl("work", sb.env, { port: 10001 }, stopped);
    expect(await main(["cdp", "work", "--close"], fakeIo(sb.env))).toBe(0);
    expect(stopped).toHaveBeenCalledOnce();
  } finally {
    close?.();
    lock.release();
    sb.cleanup();
  }
});
