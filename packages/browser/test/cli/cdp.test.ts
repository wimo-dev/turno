import { writeFileSync } from "node:fs";
import { Server } from "node:net";
import { expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.js";
import { addIdentity } from "../../src/identities.js";
import { serveEndpointControl } from "../../src/cdp-state.js";
import { acquireRuntimeLock } from "../../src/runtime-lock.js";
import { identitySettingsPath, patchProblems, readIdentitySettings } from "../../src/settings.js";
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
      const json = fakeIo(sb.env);
      expect(await main([...args, "--json"], json)).toBe(2);
      expect(json.lines).toEqual([]);
      expect(JSON.parse(json.errors.join("\n"))).toMatchObject({
        schemaVersion: 1,
        error: { exitCode: 2, message: "CDP endpoints are off. Set TURNO_BROWSER_EXPERIMENTAL_CDP=1." },
      });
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

it("uses the identity short form when the CDP command is off", async () => {
  const sb = sandbox();
  try {
    addIdentity("cdp", sb.env);
    const short = fakeIo(sb.env);
    const long = fakeIo(sb.env);
    expect(await main(["cdp", "snapshot", "--help"], short)).toBe(0);
    expect(await main(["do", "cdp", "snapshot", "--help"], long)).toBe(0);
    expect(short.lines).toEqual(long.lines);
    expect(short.errors).toEqual([]);
  } finally {
    sb.cleanup();
  }
});

it("reads the CDP format and policy only when enabled", () => {
  const sb = sandbox();
  try {
    const enabled = { ...sb.env, TURNO_BROWSER_EXPERIMENTAL_CDP: "1" };
    addIdentity("work", sb.env);
    const settings = readIdentitySettings("work", sb.env);
    const path = identitySettingsPath("work", sb.env);
    // A 21 file is read without the flag too (r258): the CDP keys are refused by key, so dropping
    // the experimental flag does not lock a person out of an identity that used them.
    writeFileSync(path, JSON.stringify({ ...settings, version: 21, cdp: false }));
    expect(() => readIdentitySettings("work", sb.env)).toThrow(/unknown key "cdp"/);
    expect(readIdentitySettings("work", enabled)?.version).toBe(21);

    const policy = { disabled: ["cdp" as const] };
    writeFileSync(path, JSON.stringify({ ...settings, version: 20, policy }));
    expect(() => readIdentitySettings("work", sb.env)).toThrow(/unknown feature "cdp"/);
    expect(readIdentitySettings("work", enabled)?.policy).toEqual(policy);
    expect(patchProblems(settings, { policy }, sb.env).join()).toContain('unknown feature "cdp"');
    expect(patchProblems(settings, { policy }, enabled)).toEqual([]);

    writeFileSync(path, JSON.stringify({ ...settings, version: 20, cdp: false }));
    expect(() => readIdentitySettings("work", sb.env)).toThrow(/unknown key "cdp"/);
    expect(readIdentitySettings("work", enabled)?.cdp).toBe(false);
  } finally {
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
