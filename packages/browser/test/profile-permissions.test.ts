import { chmodSync, mkdirSync, statSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { identityDir, identityStateDir } from "../src/ids.js";
import { profilePermissionFindings, profilePermissionsEnabled } from "../src/profile-permissions.js";
import { vaultPath } from "../src/vault.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  vi.restoreAllMocks();
  sb.cleanup();
});

it("defaults off and gives the flag precedence", () => {
  expect(profilePermissionsEnabled(undefined, {})).toBe(false);
  expect(profilePermissionsEnabled(undefined, { TURNO_BROWSER_PROFILE_PERMISSIONS: "on" })).toBe(true);
  expect(profilePermissionsEnabled("off", { TURNO_BROWSER_PROFILE_PERMISSIONS: "on" })).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "reports each shared path with the appropriate mode and leaves it intact",
  () => {
    const profile = identityDir("work", sb.env);
    const state = identityStateDir("work", sb.env);
    mkdirSync(profile, { recursive: true });
    mkdirSync(state, { recursive: true });
    chmodSync(profile, 0o755);
    chmodSync(state, 0o720);
    const vault = sb.write(".local/share/turno/browser/identities/work.vault.json", "{}");
    chmodSync(vault, 0o640);
    expect(vault).toBe(vaultPath("work", sb.env));
    expect(profilePermissionFindings("work", sb.env)).toEqual([
      expect.objectContaining({ path: profile, fix: `chmod 700 ${profile}` }),
      expect.objectContaining({ path: state, fix: `chmod 700 ${state}` }),
      expect.objectContaining({ path: vault, fix: `chmod 600 ${vault}` }),
    ]);
    expect([profile, state, vault].map((path) => statSync(path).mode & 0o777)).toEqual([0o755, 0o720, 0o640]);
  },
);

it.skipIf(process.platform === "win32")("accepts a private profile with data and vault files absent", () => {
  const profile = identityDir("work", sb.env);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  expect(profilePermissionFindings("work", sb.env)).toEqual([]);
});

it.skipIf(process.platform === "win32")("reports a different owner even when the mode is private", () => {
  const profile = identityDir("work", sb.env);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const owner = statSync(profile).uid;
  vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
  expect(profilePermissionFindings("work", sb.env)).toEqual([
    expect.objectContaining({
      path: profile,
      reason: expect.stringContaining(`owned by UID ${owner}`),
      fix: `sudo chown ${owner + 1} ${profile}`,
    }),
  ]);
});

it.skipIf(process.platform === "win32")("doctor prints an action and leaves the mode alone with fix on", async () => {
  const profile = identityDir("work", sb.env);
  mkdirSync(profile, { recursive: true });
  chmodSync(profile, 0o755);
  const doctor = {
    env: sb.env,
    launch: false,
    fix: true,
    procTable: () => new Map(),
    chrome: () => ({ path: "/opt/chrome/chrome" }),
    otherBrowsers: () => [],
    fontFamilies: () => [],
  };
  const off = await runDoctor(doctor);
  expect(off.checks.filter((row) => row.text.startsWith("profile permissions:"))).toEqual([]);
  const on = await runDoctor({ ...doctor, env: { ...sb.env, TURNO_BROWSER_PROFILE_PERMISSIONS: "on" } });
  expect(on.checks.filter((row) => row.text.startsWith("profile permissions:"))).toEqual([
    {
      area: "identity work",
      level: "warn",
      text: `profile permissions: ${profile}: mode 0755 grants group or other access`,
      fix: `chmod 700 ${profile}`,
    },
  ]);
  expect(statSync(profile).mode & 0o777).toBe(0o755);
});
