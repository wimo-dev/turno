import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import { type DoTransport, type Emulation, browserDo } from "../../src/cli/do.js";
import { readTool } from "../../src/read-tool.js";
import { STANDALONE_NAMES } from "../../src/names.js";
import { NOTE_HEADINGS } from "../../src/notes.js";
import { ctx, fakeIo } from "./helpers.js";

/** A transport that records the calls `do` makes and answers each with a page, or with `answer`. */
function recording(
  emulation?: Emulation,
  answer?: (args: Record<string, unknown>) => string,
): {
  transport: DoTransport;
  calls: { tool: string; args: Record<string, unknown> }[];
} {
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
          emulation,
          call: async (tool, args) => {
            calls.push({ tool, args });
            const text = answer?.(args) ?? "### Page\n- Page URL: https://example.com/\n- Page Title: x";
            return { content: [{ type: "text", text }] };
          },
          end: async () => {},
        }),
    }),
  };
  return { transport, calls };
}

describe("do flags before the action", () => {
  it("parses common, transport and action flags like flags after the action", async () => {
    const { transport, calls } = recording();
    transport.flags = { profile: { type: "string" } };
    const targets: unknown[] = [];
    const target = transport.target;
    transport.target = async (id, parsed, io, action) => {
      targets.push({ values: parsed.values, action });
      return target(id, parsed, io, action);
    };
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const before = ["--session", "demo", "--profile=work", "--humanize", "off", "--clear", "--slowly", "--json"];
    expect(await browserDo(c, ["work", ...before, "type", "e5", "text"], fakeIo({}))).toBe(0);
    expect(await browserDo(c, ["work", "type", "e5", "text", ...before], fakeIo({}))).toBe(0);
    expect(targets[0]).toEqual(targets[1]);
    expect(calls[0]).toEqual(calls[1]);
  });

  it("rejects dash-prefixed identities and action names", async () => {
    const { transport } = recording();
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    await expect(browserDo(c, ["-work", "open", "https://example.com"], fakeIo({}))).rejects.toThrow(
      "invalid identity",
    );
    await expect(browserDo(c, ["work", "-open"], fakeIo({}))).rejects.toThrow();
    await expect(browserDo(c, ["work", "--session", "demo", "-open"], fakeIo({}))).rejects.toThrow();
  });
});

describe("do pdf", () => {
  it("passes the print options, and moves the PDF the server saved to --out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-do-pdf-"));
    const [saved, out] = [join(dir, "page.pdf"), join(dir, "out.pdf")];
    // The server links the file relative to the folder the call's _meta names.
    const { transport, calls } = recording(undefined, (args) => {
      writeFileSync(saved, "%PDF-");
      return `### Result\n- [Page as pdf](${relative((args._meta as { cwd: string }).cwd, saved)})`;
    });
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    const flags = ["--format", "A4", "--landscape", "--margin", "1cm", "--scale", "0.5", "--page-ranges", "2-3"];
    expect(await browserDo(c, ["work", "pdf", "--out", out, ...flags, "--media", "screen", "--background"], io)).toBe(
      0,
    );
    const margin = { top: "1cm", right: "1cm", bottom: "1cm", left: "1cm" };
    const options = { format: "A4", landscape: true, printBackground: true, margin, scale: 0.5, pageRanges: "2-3" };
    expect(calls).toEqual([
      { tool: "browser_pdf_save", args: { ...options, media: "screen", _meta: { cwd: process.cwd() } } },
    ]);
    expect([io.lines, readFileSync(out, "utf8"), existsSync(saved)]).toEqual([[`file: ${out}`], "%PDF-", false]);
    rmSync(dir, { recursive: true, force: true });
    // The tool's schema refuses a bad value before anything connects.
    for (const [flag, value, said] of [
      ["--scale", "3", "at most 2"],
      ["--page-ranges", "5-2", "a later one"],
    ])
      await expect(browserDo(c, ["work", "pdf", flag!, value!], fakeIo({}))).rejects.toThrow(said);
    expect(calls).toHaveLength(1);
  });
});

describe("do save", () => {
  it("calls browser_save_page with the label and --full, and prints the paths it saved", async () => {
    const { transport, calls } = recording(undefined, () => "### Result\nFolder: /out/page-x-run1");
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "save", "--label", "run1", "--full"], io)).toBe(0);
    expect(calls).toEqual([{ tool: "browser_save_page", args: { label: "run1", fullPage: true } }]);
    expect(io.lines.join("\n")).toContain("Folder: /out/page-x-run1");
    // The tool's schema refuses a bad label before anything connects.
    for (const label of ["", "a b"])
      await expect(browserDo(c, ["work", "save", "--label", label], fakeIo({}))).rejects.toThrow("at most 40");
    expect(calls).toHaveLength(1);
  });
});

describe("do resize", () => {
  it("sends the width and height to browser_resize, and refuses a size that is not <width>x<height> before any call", async () => {
    const { transport, calls } = recording();
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    expect(await browserDo(c, ["school", "resize", "1280x800"], fakeIo({}))).toBe(0);
    expect(calls).toEqual([{ tool: "browser_resize", args: { width: 1280, height: 800 } }]);
    for (const bad of ["1280", "0x800", "1280x", "12.5x800", "1280x800px"]) {
      const err = await browserDo(c, ["school", "resize", bad], fakeIo({})).catch((e: Error) => e.message);
      expect(err).toContain(`resize takes <width>x<height> in pixels, 1 or more each, like 1280x800, not "${bad}"`);
    }
    expect(calls).toHaveLength(1);
  });
});

describe("do --humanize", () => {
  it("sends the level in the call's _meta, for that action only, and refuses one that is not a level", async () => {
    const { transport, calls } = recording();
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "click", "e12", "--humanize", "off"], io)).toBe(0);
    expect(await browserDo(c, ["work", "click", "e12"], io)).toBe(0);
    expect(calls.map((x) => x.args._meta)).toEqual([{ humanize: "off" }, undefined]);
    const err = await browserDo(c, ["work", "click", "e12", "--humanize", "slow"], io).catch((e: Error) => e.message);
    expect(err).toMatch(/--humanize must be off, light, full, adaptive, auto, not "slow"/);
    expect(calls).toHaveLength(2);
  });
});

/**
 * A transport whose server runs on `engine`: browser_read is the real tool, on a browser with no
 * page; any other tool is a failure of the test.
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
            throw new Error(`do read called ${tool}`);
          },
          end: async () => {},
        }),
    }),
  };
  return { transport, calls };
}

describe("do read", () => {
  it.each(["chrome", "camoufox"])("on %s, reads with browser_read alone and runs no script", async (engine) => {
    const { transport, calls } = onEngine(engine);
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "read", "e7"], io)).toBe(1);
    expect(io.errors.join("\n")).toMatch(/There is no page to read/);
    expect(calls).toEqual([{ tool: "browser_read", args: { text: true, target: "e7" } }]);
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
    expect(await browserDo(c, ["work", "read"], io)).toBe(1);
    expect(io.lines).toEqual([]);
    expect(io.errors.join("\n")).toBe(
      "error: the background server of work is from an older turno-browser: it answered browser_read with a snapshot, not the page's text. Restart it with `turno-browser background stop work`; the next command starts the current one",
    );
    expect(calls).toEqual(["browser_read"]);
  });

  it("under turno, says only to restart an MCP server named background: turno has no `background` command", async () => {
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
            call: async () => ({
              content: [{ type: "text", text: "### Page\n- Page URL: https://example.com/\n- Page Title: x" }],
            }),
            end: async () => {},
          }),
      }),
    };
    const names = { ...STANDALONE_NAMES, browser: "turno browser", subject: "browser " };
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), names, doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "read"], io)).toBe(1);
    expect(io.errors.join("\n")).toBe(
      "error: the server of work is from an older turno-browser: it answered browser_read with a snapshot, not the page's text. Restart it",
    );
  });

  it("fails the same way when that server refuses the text on Camoufox, and runs no script", async () => {
    const calls: string[] = [];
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
            call: async (tool) => {
              calls.push(tool);
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "### Error\nbrowser_read with text: true is not available with the Camoufox engine: it reads the text in Patchright's isolated script world, and Camoufox runs on stock Playwright. Use browser_snapshot, or browser_read without text.",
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
    expect(await browserDo(c, ["work", "read"], io)).toBe(1);
    expect(io.errors.join("\n")).toBe(
      "error: the server of work is from an older turno-browser: it does not read the page's text on Camoufox. Restart it",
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
    expect(await browserDo(c, ["work", "call", "browser_read"], io)).toBe(0);
    expect(io.errors).toEqual([]);
    expect(io.lines.join("\n")).toContain("- paragraph [ref=e2]: Hello");
  });
});

describe("do open --wait-server", () => {
  const refused = {
    content: [
      { type: "text", text: "### Error\nError: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/" },
    ],
    isError: true,
  };
  const page = { content: [{ type: "text", text: "### Page\n- Page URL: http://localhost:5173/\n- Page Title: app" }] };
  /** Chrome reloads its own connection-error page; a try that runs into that reload is interrupted. */
  const interrupted = (to: string, from = "http://localhost:5173/") => ({
    content: [
      {
        type: "text",
        text: `### Error\nError: tab._raceAgainstModalStates: Navigation to "${from}" is interrupted by another navigation to "${to}"`,
      },
    ],
    isError: true,
  });
  /** Answers refused `n` times, then the page; records when each call came. */
  function upAfter(n: number): { transport: DoTransport; at: number[] } {
    return answers((i) => (i >= n ? page : refused));
  }
  /** Answers the `i`th call (from 0) with `answer(i)`; records when each call came. */
  function answers(answer: (i: number) => object): { transport: DoTransport; at: number[] } {
    const at: number[] = [];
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
            call: async () => (at.push(Date.now()), answer(at.length - 1)),
            end: async () => {},
          }),
      }),
    };
    return { transport, at };
  }
  const run = async (n: number | ((i: number) => object), ...flags: string[]) => {
    const { transport, at } = typeof n === "number" ? upAfter(n) : answers(n);
    const io = fakeIo({});
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const code = await browserDo(c, ["work", "open", "http://localhost:5173/", ...flags], io).catch(
      (e: Error) => e.message,
    );
    return { code, io, gaps: at.slice(1).map((t, i) => t - at[i]!) };
  };

  it("tries again while the server refuses, waiting longer each time, and opens the page once it answers", async () => {
    const r = await run(3, "--wait-server", "30s");
    expect(r.code).toBe(0);
    expect(r.io.lines).toEqual(["url: http://localhost:5173/", "title: app"]);
    expect(r.gaps).toHaveLength(3);
    expect(r.gaps[0]).toBeGreaterThanOrEqual(240);
    expect(r.gaps[2]! - r.gaps[0]!).toBeGreaterThan(500);
  });

  it("fails clearly once the duration runs out, and never waits past it", async () => {
    const start = Date.now();
    const r = await run(Number.POSITIVE_INFINITY, "--wait-server", "1s");
    expect(r.code).toBe(1);
    expect(Date.now() - start).toBeLessThan(1900);
    expect(r.io.errors).toEqual([
      `error: nothing answered at http://localhost:5173/ for 1s (${r.gaps.length + 1} tries): start the server, or wait longer with --wait-server`,
    ]);
  });

  it("makes its last try at the end of the duration, with the last wait cut to what is left", async () => {
    // Tries at 0, 250 and 750 ms are refused; the wait before the fourth is cut to the 250 ms left.
    const r = await run(3, "--wait-server", "1s");
    expect(r.code).toBe(0);
    expect(r.gaps).toHaveLength(3);
    expect(r.io.lines).toEqual(["url: http://localhost:5173/", "title: app"]);
  });

  it("tries once more when a try after a refusal runs into Chrome's own reload of that address", async () => {
    const seq = [refused, refused, interrupted("http://localhost:5173/"), page];
    const r = await run((i) => seq[i]!, "--wait-server", "30s");
    expect(r.code).toBe(0);
    expect(r.gaps).toHaveLength(3);
    expect(r.io.lines).toEqual(["url: http://localhost:5173/", "title: app"]);
  });

  it("stops at an interruption by another address, or one with no refusal before it", async () => {
    const elsewhere = [refused, interrupted("http://localhost:5173/login"), page];
    const away = await run((i) => elsewhere[i]!, "--wait-server", "30s");
    expect(away).toMatchObject({ code: 1, gaps: [expect.any(Number)] });
    expect(away.io.errors[0]).toMatch(/interrupted by another navigation to "http:\/\/localhost:5173\/login"/);
    const first = [interrupted("http://localhost:5173/"), page];
    const unrefused = await run((i) => first[i]!, "--wait-server", "30s");
    expect(unrefused).toMatchObject({ code: 1, gaps: [] });
    expect(unrefused.io.errors[0]).toMatch(/interrupted by another navigation/);
  });

  it("takes two addresses as the same one when they differ only by the root's slash or the fragment", async () => {
    const same: [string, string][] = [
      ["http://localhost:5173", "http://localhost:5173/"],
      ["http://localhost:5173/", "http://localhost:5173/#top"],
      ["http://LOCALHOST:5173/app?a=1", "http://localhost:5173/app?a=1#x"],
    ];
    for (const [from, to] of same) {
      const seq = [refused, interrupted(to, from), page];
      expect(await run((i) => seq[i]!, "--wait-server", "30s"), `${from} ${to}`).toMatchObject({ code: 0 });
    }
    const other: [string, string][] = [
      ["http://localhost:5173/app", "http://localhost:5173/app/"],
      ["http://localhost:5173/?a=1", "http://localhost:5173/?a=2"],
      ["http://localhost:5173/", "http://localhost:5174/"],
    ];
    for (const [from, to] of other) {
      const seq = [refused, interrupted(to, from), page];
      expect(await run((i) => seq[i]!, "--wait-server", "30s"), `${from} ${to}`).toMatchObject({ code: 1 });
    }
  });

  it("without the flag, one try; a bad duration is refused before any call", async () => {
    const r = await run(1);
    expect(r).toMatchObject({ code: 1, gaps: [] });
    expect(r.io.errors[0]).toMatch(/ERR_CONNECTION_REFUSED/);
    expect((await run(0, "--wait-server", "soon")).code).toMatch(/--wait-server takes a duration like 30s/);
    expect((await run(0, "--wait-server", `${"9".repeat(310)}s`)).code).toMatch(/--wait-server takes a duration/);
  });
});

/** A transport whose every call answers `result`. */
function answering(result: { content: unknown[]; isError?: boolean }): DoTransport {
  return {
    help: { intro: "", session: "", output: "" },
    flags: {},
    target: async (id) => ({
      head: { identity: id, server: null, profile: null },
      info: () => ({ name: "default", ownerPid: 1, owner: "test", resumed: false }),
      describe: () => ({ open: false, lines: [] }),
      end: async () => false,
      session: async (fn) => await fn({ resumed: false, call: async () => result, end: async () => {} }),
    }),
  };
}

describe("do call --result-only", () => {
  const page = "### Ran Playwright code\n```js\nawait page.evaluate()\n```\n### Page\n- Page URL: https://example.com/";
  const run = async (result: { content: unknown[]; isError?: boolean }, ...flags: string[]) => {
    const io = fakeIo({});
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: answering(result) });
    const code = await browserDo(c, ["work", "call", "browser_evaluate", "--result-only", ...flags], io).catch(
      (e: Error) => e.message,
    );
    return { code, out: io.lines, err: io.errors };
  };
  const text = (t: string) => ({ type: "text", text: t });

  it("prints the Result section alone, as the tool returned it; notes go to stderr", async () => {
    const r = await run({ content: [text(`### Result\n{"a": 1}\n${page}\n### Events\n- New tab opened`)] });
    expect(r).toEqual({ code: 0, out: ['{"a": 1}'], err: ["note: New tab opened"] });
  });

  it("without a Result section, prints what is not framing, unfenced", async () => {
    const r = await run({ content: [text(`${page}\n### Snapshot\n\`\`\`yaml\n- button "Go" [ref=e2]\n\`\`\``)] });
    expect(r).toEqual({ code: 0, out: ['- button "Go" [ref=e2]'], err: [] });
  });

  it("sends the vault notice of a trailer to stderr, with or without a Result", async () => {
    const vault =
      "### Vault\nThe identity's vault values could not be read (locked), so this result may show one. Tell the person; turno reads them again on a later call.";
    const note = `note: ${vault.split("\n")[1]}`;
    expect(await run({ content: [text(`### Result\n42\n${page}\n${vault}`)] })).toEqual({
      code: 0,
      out: ["42"],
      err: [note],
    });
    const bare = await run({ content: [text(`${page}\n### Snapshot\n- link "a"\n${vault}`)] });
    expect(bare).toEqual({ code: 0, out: ['- link "a"'], err: [note] });
  });

  it("leaves out the open tabs and sends turno's notes and a pause to stderr, with or without a Result", async () => {
    // Every note turno writes, each with a line of its own.
    const framing = [
      "### Open tabs\n- 0: [a](https://a.example/)\n- 1: (current) [b](https://b.example/)",
      "### Paused\n- paused at the debugger",
      ...NOTE_HEADINGS.map((h) => `### ${h}\n- what ${h} says`),
    ].join("\n");
    const err = ["note: paused at the debugger", ...NOTE_HEADINGS.map((h) => `note: what ${h} says`)];
    const snapshot = await run({
      content: [text(`${framing}\n### Snapshot\n\`\`\`yaml\n- button "Go" [ref=e2]\n\`\`\``)],
    });
    expect(snapshot.out).toEqual(['- button "Go" [ref=e2]']);
    expect([...snapshot.err].sort()).toEqual([...err].sort());
    // Two Result sections: both, in order.
    const two = await run({ content: [text(`### Result\n"a"\n${framing}`), text('### Result\n"b"')] });
    expect(two.out).toEqual(['"a"', "", '"b"']);
    expect([...two.err].sort()).toEqual([...err].sort());
  });

  it("sends the server's marked note to stderr and keeps a section of the result with the same title", async () => {
    const note = {
      type: "text",
      text: "### Provenance\nhttps://a.example is not one of this identity's sites",
      _meta: { "turno/note": "provenance" },
    };
    const own = await run({ content: [text("### Result\nok\n### Provenance\nexample")] });
    expect(own).toEqual({ code: 0, out: ["ok"], err: [] });
    const bare = await run({ content: [text("### Provenance\nexample")] });
    expect(bare).toEqual({ code: 0, out: ["example"], err: [] });
    const both = await run({ content: [text("### Provenance\nexample"), note] });
    expect(both).toEqual({
      code: 0,
      out: ["example"],
      err: ["note: https://a.example is not one of this identity's sites"],
    });
  });

  it("an error prints nothing on stdout and exits 1", async () => {
    const r = await run({ content: [text("### Error\nError: Ref e9 not found")], isError: true });
    expect(r).toEqual({ code: 1, out: [], err: ["error: Ref e9 not found"] });
  });

  it("--out saves a result with no image as UTF-8 text instead of printing it; notes still go to stderr", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tb-result-")), "requests.log");
    const words = await run(
      { content: [text(`### Result\n"é ñ ü"\n${page}\n### Events\n- New tab opened`)] },
      "--out",
      file,
    );
    expect(words).toEqual({ code: 0, out: [], err: ["note: New tab opened"] });
    expect(readFileSync(file)).toEqual(Buffer.from('"é ñ ü"\n', "utf8"));
    expect(await run({ content: [text(page)] }, "--out", file)).toEqual({ code: 0, out: [], err: [] });
    expect(readFileSync(file, "utf8")).toBe("");
    rmSync(dirname(file), { recursive: true, force: true });
  });

  it("an image needs --out, which saves exactly one; --out and --json are refused where they do not fit", async () => {
    const image = { type: "image", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") };
    expect(await run({ content: [image] })).toEqual({
      code: 1,
      out: [],
      err: ["error: browser_evaluate returned image/png, not text: add --out <file> to save it"],
    });
    const file = join(mkdtempSync(join(tmpdir(), "tb-result-")), "shot.png");
    expect(await run({ content: [text("### Result\nsaved"), image] }, "--out", file)).toEqual({
      code: 0,
      out: ["saved"],
      err: [],
    });
    expect(readFileSync(file, "utf8")).toBe("png-bytes");
    expect((await run({ content: [image, image] }, "--out", file)).err).toEqual([
      "error: browser_evaluate returned image/png, image/png, not text: --out saves exactly one image",
    ]);
    expect((await run({ content: [] }, "--json")).code).toMatch(/drop --json/);
    const io = fakeIo({});
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: answering({ content: [] }) });
    await expect(browserDo(c, ["work", "call", "x", "--out", file], io)).rejects.toThrow(/goes with --result-only/);
    rmSync(dirname(file), { recursive: true, force: true });
  });

  it("--out that cannot be written says which file and why in one line, prints nothing and exits 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-result-"));
    const image = { type: "image", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") };
    const saved = text("### Result\nsaved");
    const locked = join(dir, "locked");
    mkdirSync(locked, { mode: 0o500 });
    const cases: [unknown[], string, string][] = [
      [[saved, image], join(dir, "no", "x.png"), "its folder does not exist"],
      [[saved], dir, "it is a folder"],
    ];
    // A folder with no write permission, where a user that is not root can tell.
    if (process.platform !== "win32" && process.getuid?.() !== 0)
      cases.push([[saved], join(locked, "r.txt"), "no permission to write there"]);
    for (const [content, out, why] of cases)
      expect(await run({ content }, "--out", out)).toEqual({
        code: 1,
        out: [],
        err: [`error: cannot write ${out}: ${why}`],
      });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("do type --clear", () => {
  it("with --slowly empties the field and types into it in one batch, and is refused without it", async () => {
    const { transport, calls } = recording();
    const c = ctx({} as BrowserFunctions, {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "type", "e5", "new", "--slowly", "--clear", "--submit"], io)).toBe(0);
    const typed = { target: "e5", text: "new", submit: true, slowly: true };
    expect(calls).toEqual([
      {
        tool: "browser_batch",
        args: {
          actions: [
            { tool: "browser_type", arguments: { target: "e5", text: "" } },
            { tool: "browser_type", arguments: typed },
          ],
        },
      },
    ]);
    const refused = await browserDo(c, ["work", "type", "e5", "new", "--clear"], io).catch((e: Error) => e.message);
    expect(refused).toMatch(/--clear goes with --slowly: without it, type already replaces the field's text/);
    expect(calls).toHaveLength(1);
  });
});

describe("do emulate", () => {
  /** An api whose identity runs at humanize `level` (unset: the default). */
  const at = (level?: string) =>
    ({
      checkIdentitySettings: () => ({ settings: level ? { humanize: { level } } : undefined }),
    }) as unknown as BrowserFunctions;

  it("calls browser_emulate_media with the features named, default as null, and refuses none or a bad value", async () => {
    const { transport, calls } = recording();
    const c = ctx(at(), {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "emulate", "--color-scheme", "dark", "--contrast", "default"], io)).toBe(0);
    expect(calls).toEqual([{ tool: "browser_emulate_media", args: { colorScheme: "dark", contrast: null } }]);
    expect(io.lines).toContain("emulating: color-scheme dark");
    expect(io.errors).toEqual([]);
    const err = (args: string[]) => browserDo(c, ["work", "emulate", ...args], io).catch((e: Error) => e.message);
    expect(await err([])).toMatch(/emulate needs at least one of --color-scheme, --reduced-motion/);
    expect(await err(["--forced-colors", "on"])).toMatch(/--forced-colors takes active, none, default, not "on"/);
    expect(calls).toHaveLength(1);
  });

  it("under humanize full, refuses forced colors off Windows and warns for the rest", async () => {
    const run = async (api: BrowserFunctions, platform: NodeJS.Platform, args: string[]) => {
      const { transport, calls } = recording();
      const io = fakeIo({});
      const c = ctx(api, { platform }, { ...standaloneHost(), doTransport: transport });
      const code = await browserDo(c, ["work", "emulate", ...args], io).catch((e: Error) => e.message);
      return { code, calls: calls.length, errors: io.errors };
    };
    const refused = await run(at("full"), "darwin", ["--forced-colors", "active"]);
    expect(refused).toMatchObject({ calls: 0 });
    expect(refused.code).toMatch(
      /--forced-colors active is Windows' contrast mode, and a real Chrome on darwin never reports it/,
    );
    // The --humanize of the command counts as the identity's would.
    expect((await run(at(), "linux", ["--forced-colors", "active", "--humanize", "full"])).calls).toBe(0);
    expect(await run(at("full"), "win32", ["--forced-colors", "active"])).toMatchObject({ code: 0, calls: 1 });
    const dark = await run(at("full"), "linux", ["--color-scheme", "dark"]);
    expect(dark).toMatchObject({ code: 0, calls: 1 });
    expect(dark.errors[0]).toMatch(/^warning: humanize is full: emulated media features are an override of the page/);
    expect((await run(at("light"), "linux", ["--forced-colors", "active"])).errors).toEqual([]);
  });

  it("tabs new and select set the media features the session emulates, and only those, and its CPU rate", async () => {
    const none = recording();
    const c = ctx(at(), {}, { ...standaloneHost(), doTransport: none.transport });
    expect(await browserDo(c, ["work", "tabs", "select", "1"], fakeIo({}))).toBe(0);
    expect(none.calls[1]).toEqual({ tool: "browser_emulate_media", args: { _meta: { cpuRate: 1 } } });
    const dark = recording({ "color-scheme": "dark" });
    const d = ctx(at(), {}, { ...standaloneHost(), doTransport: dark.transport });
    expect(await browserDo(d, ["work", "tabs", "new"], fakeIo({}))).toBe(0);
    expect(dark.calls[1]).toEqual({
      tool: "browser_emulate_media",
      args: { colorScheme: "dark", _meta: { cpuRate: 1 } },
    });
  });

  it("--cpu goes to the server in _meta.cpuRate, beside --humanize; a rate under 1 is refused", async () => {
    const { transport, calls } = recording();
    const c = ctx(at(), {}, { ...standaloneHost(), doTransport: transport });
    const io = fakeIo({});
    expect(await browserDo(c, ["work", "emulate", "--cpu", "4", "--humanize", "light"], io)).toBe(0);
    expect(calls).toEqual([{ tool: "browser_emulate_media", args: { _meta: { cpuRate: 4, humanize: "light" } } }]);
    expect(io.lines).toContain("emulating: cpu 4x slower");
    for (const bad of ["0.5", "fast", ""])
      expect(await browserDo(c, ["work", "emulate", "--cpu", bad], io).catch((e: Error) => e.message)).toMatch(
        /--cpu takes how many times slower the CPU runs, 1 or more/,
      );
  });
});
