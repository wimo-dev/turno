import { afterEach, beforeEach, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { planSettings } from "../src/session-export.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

it("identity.json extensions is format 18, refused with an engine that cannot load it, and never exported", () => {
  expect(writeIdentitySettings("work", { extensions: ["/opt/ext/one"] }, sb.env)).toMatchObject({ version: 18 });
  expect(() => writeIdentitySettings("work", { engine: "lightpanda" }, sb.env)).toThrow(
    /does not go with the lightpanda engine/,
  );
  expect(() => writeIdentitySettings("work", { extensions: ["ext/one"] }, sb.env)).toThrow(/absolute folder paths/);
  const plan = planSettings({ extensions: ["/opt/ext/one"] }, undefined);
  expect(plan.patch).toEqual({});
  expect(plan.leftOut).toEqual([{ key: "extensions", why: expect.stringMatching(/the folders are this machine's/) }]);
});
