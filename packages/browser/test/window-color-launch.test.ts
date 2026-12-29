import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEngine } from "../src/engine.js";
import { addIdentity } from "../src/identities.js";
import { identityDir, identityStateDir } from "../src/ids.js";
import { loginIdentity } from "../src/login.js";
import { writeIdentitySettings } from "../src/settings.js";
import type { Tuning } from "../src/tuning.js";
import * as api from "../src/upstream.js";
import { windowColorOf } from "../src/window-color.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Chrome never starts: both launches stop where it would, after the preferences are written. */
vi.mock("patchright-core", async (original) => ({
  ...(await original<object>()),
  chromium: {
    launchPersistentContext: async () => {
      throw new Error("launch captured");
    },
  },
}));

/** A user agent check that fails once, so the agent's Chrome opens a second time (`engine.ts`). */
vi.mock("../src/network-chrome.js", async (original) => ({
  ...(await original<object>()),
  chromeProxy: async () => ({}),
  chromeUserAgent: async () => ({ verify: {} }),
  verifyCoherence: async () => {
    throw new Error("user agent check failed");
  },
}));

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  vi.restoreAllMocks();
  sb.cleanup();
});

const themeOf = (id: string) => {
  const prefs = JSON.parse(readFileSync(join(identityDir(id, sb.env), "Default", "Preferences"), "utf8"));
  return [prefs.browser?.theme?.user_color2, prefs.extensions?.theme?.id];
};

it("the login window and the agent's Chrome both start with the identity's color", async () => {
  for (const id of ["work", "home"]) {
    addIdentity(id, sb.env);
    writeIdentitySettings(id, { windowColor: true, userAgent: false }, sb.env);
  }
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
  expect(themeOf("work")).toEqual([windowColorOf("work").userColor, "user_color_theme_id"]);

  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockRejectedValue(new Error("launch captured"));
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  await expect(
    createEngine(config).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "home", env: sb.env },
    }),
  ).rejects.toThrow("launch captured");
  expect(themeOf("home")).toEqual([windowColorOf("home").userColor, "user_color_theme_id"]);
});

it("a shape with a humanize level starts with a tuning that carries none", async () => {
  // The engine reads the level a shape settles on. A tuning a caller builds may carry only some
  // keys (a partial object, a flag-only launch), and the launch must still start.
  addIdentity("plain", sb.env);
  sb.write(".local/share/turno/browser/shapes/full.json", JSON.stringify({ name: "full", humanize: "full" }));
  writeIdentitySettings("plain", { shape: { profile: "full.json" } }, sb.env);
  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockRejectedValue(new Error("launch captured"));
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("plain", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  await expect(
    createEngine(config).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "plain", env: sb.env },
      tuning: { backgroundThrottling: false } as Tuning,
    }),
  ).rejects.toThrow("launch captured");
});

it("a line about the window color goes to the log once, though a failed user agent check opens Chrome twice", async () => {
  addIdentity("home", sb.env);
  writeIdentitySettings("home", { windowColor: true }, sb.env);
  const fake = { browser: () => ({ close: async () => {}, version: () => "157.0.0.0" }) };
  vi.spyOn(api.playwright().chromium, "launchPersistentContext")
    .mockResolvedValueOnce(fake as never)
    .mockRejectedValue(new Error("launch captured"));
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "msedge" },
    },
  };
  await expect(
    createEngine(config).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "home", env: sb.env },
      tuning: { userAgent: "coherent" } as Tuning,
    }),
  ).rejects.toThrow("launch captured");
  expect(lines.filter((l) => l.includes("user agent check failed"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("Microsoft Edge keeps its own"))).toHaveLength(1);
});

it("the agent's Chrome takes the color whatever engine identity.json names, and the login window of a Lightpanda identity does not", async () => {
  addIdentity("home", sb.env);
  writeIdentitySettings("home", { windowColor: true, userAgent: false, engine: "camoufox" }, sb.env);
  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockRejectedValue(new Error("launch captured"));
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  // `--engine chrome` runs the Chrome turno launches for a Camoufox identity: it gets the color.
  await expect(
    createEngine(config, { engine: "chrome" }).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "home", env: sb.env },
    }),
  ).rejects.toThrow("launch captured");
  expect(themeOf("home")).toEqual([windowColorOf("home").userColor, "user_color_theme_id"]);
  expect(lines.join("")).not.toMatch(/window color/);

  writeIdentitySettings("home", { engine: "lightpanda" }, sb.env);
  await expect(loginIdentity("home", { env: sb.env })).rejects.toThrow("launch captured");
  expect(themeOf("home")).toEqual([undefined, undefined]);
  expect(lines.join("")).toContain("the window color applies to the Chrome turno launches: Lightpanda keeps its own");
});

it("with the setting off, a record turno cannot read still lets the agent's Chrome and the login window start", async () => {
  for (const id of ["work", "home"]) {
    addIdentity(id, sb.env);
    writeIdentitySettings(id, { userAgent: false }, sb.env);
    mkdirSync(identityStateDir(id, sb.env), { recursive: true });
    writeFileSync(join(identityStateDir(id, sb.env), "window-color.json"), "{");
  }
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockRejectedValue(new Error("launch captured"));
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  await expect(
    createEngine(config).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "home", env: sb.env },
    }),
  ).rejects.toThrow("launch captured");
  expect(lines.filter((l) => l.includes("window-color.json cannot be used"))).toHaveLength(2);
  for (const id of ["work", "home"])
    expect(readFileSync(join(identityStateDir(id, sb.env), "window-color.json"), "utf8")).toBe("{");
});
