import { describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import { type DoTransport, READ_FUNCTION, browserDo } from "../../src/cli/do.js";
import { readTool } from "../../src/read-tool.js";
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

/** The text the old function returned through browser_evaluate, as upstream wrote its result. */
const EVALUATED = `### Result\n${JSON.stringify("Hello\n\nworld")}\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate('...');\n\`\`\``;

/**
 * A transport whose server runs on `engine`: browser_read is the real tool, on a browser with no
 * page (Camoufox refuses `text: true` before it reads one), and browser_evaluate answers as upstream.
 */
function onEngine(engine: string): {
  transport: DoTransport;
  calls: { tool: string; args: Record<string, unknown> }[];
} {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const stock = {
    schemas: new Map(),
    call: () => Promise.reject(new Error("no stock call")),
    currentPage: () => undefined,
  };
  const context = { engine, stock } as unknown as Parameters<ReturnType<typeof readTool>["handle"]>[0];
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
            if (tool === "browser_read") return await readTool().handle(context, args);
            return { content: [{ type: "text", text: EVALUATED }] };
          },
          end: async () => {},
        }),
    }),
  };
  return { transport, calls };
}

describe("do read", () => {
  it("on Camoufox, reads with browser_evaluate and the same function, and prints what it printed before", async () => {
    const { transport, calls } = onEngine("camoufox");
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["school", "read"], io)).toBe(0);
    expect(io.lines).toEqual(["Hello", "", "world"]);
    expect(io.errors).toEqual([]);
    expect(await browserDo(c, ["school", "read", "e7", "--json"], io)).toBe(0);
    expect(JSON.parse(io.lines.slice(3).join("\n"))).toMatchObject({
      tool: "browser_evaluate",
      result: "Hello\n\nworld",
    });
    expect(calls.map((x) => [x.tool, x.args])).toEqual([
      ["browser_read", { text: true }],
      ["browser_evaluate", { function: READ_FUNCTION }],
      ["browser_read", { text: true, target: "e7" }],
      ["browser_evaluate", { function: READ_FUNCTION, target: "e7" }],
    ]);
  });

  it("on Chrome, stops at browser_read's error and runs no script", async () => {
    const { transport, calls } = onEngine("chrome");
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["school", "read"], io)).toBe(1);
    expect(io.errors.join("\n")).toMatch(/There is no page to read/);
    expect(calls.map((x) => x.tool)).toEqual(["browser_read"]);
  });
});

describe("do read against a server from before browser_read's text", () => {
  it("fails loudly, says to stop the background server, and runs no script", async () => {
    const calls: string[] = [];
    const transport: DoTransport = {
      help: { intro: "", session: "", output: "" },
      flags: {},
      target: async (id) => ({
        head: { identity: id, server: "background", profile: null },
        info: () => ({ name: "default", ownerPid: 1, owner: "test", resumed: false }),
        describe: () => ({ open: false, lines: [] }),
        end: async () => false,
        session: async (fn) =>
          await fn({
            resumed: false,
            // It ignores `text` and answers with the page and its snapshot.
            call: async (tool) => {
              calls.push(tool);
              return {
                content: [
                  {
                    type: "text",
                    text: "### Page\n- Page URL: https://example.com/\n- Page Title: x\n### Snapshot\n```yaml\n- paragraph [ref=e2]: Hello\n```",
                  },
                ],
              };
            },
            end: async () => {},
          }),
      }),
    };
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["school", "read"], io)).toBe(1);
    expect(io.lines).toEqual([]);
    expect(io.errors.join("\n")).toBe(
      "error: the background server of school is from an older turno-browser: it answered browser_read with a snapshot, not the page's text. Restart it with `turno-browser background stop school`; the next command starts the current one",
    );
    expect(calls).toEqual(["browser_read"]);
  });

  it("leaves `do call browser_read` alone: a snapshot is its answer", async () => {
    const answer =
      "### Page\n- Page URL: https://example.com/\n- Page Title: x\n### Snapshot\n```yaml\n- paragraph [ref=e2]: Hello\n```";
    const transport: DoTransport = {
      help: { intro: "", session: "", output: "" },
      flags: {},
      target: async (id) => ({
        head: { identity: id, server: "background", profile: null },
        info: () => ({ name: "default", ownerPid: 1, owner: "test", resumed: false }),
        describe: () => ({ open: false, lines: [] }),
        end: async () => false,
        session: async (fn) =>
          await fn({
            resumed: false,
            call: async () => ({ content: [{ type: "text", text: answer }] }),
            end: async () => {},
          }),
      }),
    };
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["school", "call", "browser_read"], io)).toBe(0);
    expect(io.errors).toEqual([]);
    expect(io.lines.join("\n")).toContain("- paragraph [ref=e2]: Hello");
  });
});
