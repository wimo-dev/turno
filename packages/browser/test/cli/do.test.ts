import { describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import { type DoTransport, browserDo } from "../../src/cli/do.js";
import { ctx, fakeIo } from "./helpers.js";

/** A transport that records the calls `do` makes and answers each with a page. */
function recording(): { transport: DoTransport; calls: { tool: string; args: Record<string, unknown> }[] } {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const transport: DoTransport = {
    help: { intro: "", session: "", output: "" },
    flags: {},
    target: async (id) => ({
      head: { identity: id, server: null, profile: null },
      info: () => ({ name: "default", ownerPid: 1, owner: "test", resumed: false }),
      describe: () => ({ open: false, lines: [] }),
      end: async () => false,
      session: async (fn) =>
        await fn({
          resumed: false,
          call: async (tool, args) => {
            calls.push({ tool, args });
            return { content: [{ type: "text", text: "### Page\n- Page URL: https://example.com/\n- Page Title: x" }] };
          },
          end: async () => {},
        }),
    }),
  };
  return { transport, calls };
}

describe("do --humanize", () => {
  it("sends the level in the call's _meta, for that action only, and refuses one that is not a level", async () => {
    const { transport, calls } = recording();
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["school", "click", "e12", "--humanize", "off"], io)).toBe(0);
    expect(await browserDo(c, ["school", "click", "e12"], io)).toBe(0);
    expect(calls.map((x) => x.args._meta)).toEqual([{ humanize: "off" }, undefined]);
    const err = await browserDo(c, ["school", "click", "e12", "--humanize", "slow"], io).catch((e: Error) => e.message);
    expect(err).toMatch(/--humanize must be off, light, full, adaptive, auto, not "slow"/);
    expect(calls).toHaveLength(2);
  });
});
