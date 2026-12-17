import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addIdentity } from "../src/identities.js";
import { loginIdentity } from "../src/login.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** The `login` window's launch options and permissions, caught before a Chrome would start. */
const seen = vi.hoisted(() => ({ options: {} as Record<string, unknown>, permissions: undefined as unknown }));
vi.mock("patchright-core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  chromium: {
    launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
      seen.options = options;
      return { close: async () => {}, pages: () => [], on: () => {} };
    },
  },
}));
vi.mock("../src/startup-tab.js", () => ({ replaceStartupTab: async () => {} }));
vi.mock("../src/permissions.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyPermissions: async (_ctx: unknown, permissions: unknown) => {
    seen.permissions = permissions;
    throw new Error("stop here");
  },
}));

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

it("the login window tells sites the identity's geolocation, and denies it with no exit point", async () => {
  const permissions = { geolocation: { grant: ["https://maps.example"] } };
  writeIdentitySettings("work", { permissions, geolocation: { latitude: 10.5, longitude: 20.25 } }, sb.env);
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("stop here");
  expect(seen.options.geolocation).toEqual({ latitude: 10.5, longitude: 20.25, accuracy: 100 });
  expect(seen.permissions).toEqual(permissions);
  writeIdentitySettings("work", { geolocation: "exit" }, sb.env);
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("stop here");
  expect(seen.options).not.toHaveProperty("geolocation");
  expect(seen.permissions).toEqual({ geolocation: "deny" });
});
