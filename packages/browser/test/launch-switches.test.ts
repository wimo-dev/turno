import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as features from "../src/chrome-features.js";
import { createEngine } from "../src/engine.js";
import * as exitGeo from "../src/exit-geo.js";
import { addIdentity } from "../src/identities.js";
import { loginIdentity } from "../src/login.js";
import { withProfile } from "../src/session-export.js";
import { writeIdentitySettings } from "../src/settings.js";
import { BACKGROUND_SWITCHES } from "../src/tuning.js";
import * as api from "../src/upstream.js";
import { sandbox } from "./helpers/sandbox.js";

const launch = vi.hoisted(() =>
  vi.fn(async (_dir: string, _options: Record<string, unknown>) => {
    throw new Error("launch captured");
  }),
);
vi.mock("patchright-core", async (original) => ({
  ...(await original<object>()),
  chromium: { launchPersistentContext: launch },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("keeps software WebGL by default only on macOS", () => {
  expect(features.droppedChromeDefaults("darwin")).toEqual([]);
  for (const platform of ["linux", "win32"] as const)
    expect(features.droppedChromeDefaults(platform)).toEqual([features.UNSAFE_SWIFTSHADER]);
});

it("combines the login and export defaults with the system keychain", async () => {
  const sb = sandbox();
  vi.spyOn(features, "droppedChromeDefaults").mockReturnValue(["--test-default"]);
  try {
    addIdentity("work", sb.env);
    writeIdentitySettings("work", { keychain: "system" }, sb.env);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
    await expect(withProfile("work", sb.env, "export", async () => {})).rejects.toThrow("launch captured");
    expect(launch).toHaveBeenCalledTimes(2);
    for (const [, options] of launch.mock.calls)
      expect(options.ignoreDefaultArgs).toEqual([
        ...features.droppedChromeDefaults(),
        "--use-mock-keychain",
        "--password-store=basic",
      ]);
  } finally {
    sb.cleanup();
  }
});

it.each([false, true])("merges Chrome switches for isolated=%s", async (isolated) => {
  const sb = sandbox();
  vi.spyOn(features, "droppedChromeDefaults").mockReturnValue(["--test-default"]);
  try {
    const real = api.upstream();
    const start = vi.fn(async (_config: api.McpConfig) => {
      throw new Error("launch captured");
    });
    vi.spyOn(api, "upstream").mockReturnValue({ ...real, tools: { ...real.tools, createBrowserWithInfo: start } });
    const persistent = vi
      .spyOn(api.playwright().chromium, "launchPersistentContext")
      .mockRejectedValue(new Error("launch captured"));
    for (const ignore of [[BACKGROUND_SWITCHES[0], "--custom"], true] as const) {
      const config: api.McpConfig = {
        server: {},
        browser: {
          browserName: "chromium",
          isolated,
          userDataDir: join(sb.home, "profile"),
          launchOptions: { args: ["--mine"], ignoreDefaultArgs: ignore === true ? true : [...ignore] },
        },
      };
      await expect(
        createEngine(config).launch({
          config,
          clientInfo: { cwd: sb.home, clientName: "test" },
          cliOptions: {},
          title: "test",
        }),
      ).rejects.toThrow("launch captured");
      const options = isolated ? start.mock.lastCall?.[0].browser.launchOptions : persistent.mock.lastCall?.[1];
      expect(options?.args).toContain("--mine");
      expect(options?.args).not.toContain(BACKGROUND_SWITCHES[0]);
      if (ignore === true) {
        expect(options?.ignoreDefaultArgs).toBe(true);
        for (const flag of BACKGROUND_SWITCHES) expect(options?.args).not.toContain(flag);
      } else {
        expect(options?.ignoreDefaultArgs).toEqual(
          expect.arrayContaining([...features.droppedChromeDefaults(), ...ignore]),
        );
        expect(options?.args).toEqual(expect.arrayContaining(BACKGROUND_SWITCHES.slice(1)));
      }
    }
  } finally {
    sb.cleanup();
  }
});

it("uses the proxy from Chrome launch arguments for exit geolocation", async () => {
  const sb = sandbox();
  try {
    addIdentity("work", sb.env);
    writeIdentitySettings("work", { geolocation: "exit", userAgent: false }, sb.env);
    const server = "http://127.0.0.1:8080";
    const point = { latitude: 48.86, longitude: 2.35 };
    const lookup = vi.spyOn(exitGeo, "exitPoint").mockResolvedValue(point);
    const persistent = vi
      .spyOn(api.playwright().chromium, "launchPersistentContext")
      .mockRejectedValue(new Error("launch captured"));
    const config: api.McpConfig = {
      server: {},
      browser: {
        browserName: "chromium",
        isolated: false,
        userDataDir: join(sb.home, "profile"),
        launchOptions: { args: [`--proxy-server=${server}`] },
      },
    };
    await expect(
      createEngine(config).launch({
        config,
        clientInfo: { cwd: sb.home, clientName: "test" },
        cliOptions: {},
        title: "test",
        identity: { id: "work", env: sb.env },
      }),
    ).rejects.toThrow("launch captured");
    expect(lookup).toHaveBeenCalledWith(expect.anything(), { server });
    expect(persistent.mock.lastCall?.[1]?.geolocation).toMatchObject(point);
  } finally {
    sb.cleanup();
  }
});
