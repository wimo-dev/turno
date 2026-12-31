import { expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../src/engine.js";
import { addIdentity } from "../../src/identities.js";
import { sandbox } from "../helpers/sandbox.js";
import { fakeIo } from "./helpers.js";

/** A CDP endpoint is a start a person or a tool asked for: its launch takes the next exit. */
const launches: LaunchRequest[] = [];
vi.mock("../../src/engine.js", async (original) => ({
  ...(await original<typeof import("../../src/engine.js")>()),
  createEngine: () => ({
    id: "chrome",
    async launch(request: LaunchRequest) {
      launches.push(request);
      throw new Error("no browser in this test");
    },
  }),
}));

it("launches a CDP endpoint's browser as a new start of the rotation", async () => {
  const sb = sandbox();
  try {
    addIdentity("work", sb.env);
    const { main } = await import("../../src/cli/main.js");
    const io = fakeIo({ ...sb.env, TURNO_BROWSER_EXPERIMENTAL_CDP: "1" });
    expect(await main(["cdp", "work", "--yes", "--headless", "--", process.execPath, "-e", ""], io)).not.toBe(0);
    expect(launches.map((l) => l.launchKind)).toEqual(["cdp"]);
  } finally {
    sb.cleanup();
  }
});
