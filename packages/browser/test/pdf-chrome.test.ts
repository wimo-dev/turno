import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { pdfOptionTools } from "../src/pdf-tool.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** browser_pdf_save's print options on a real Google Chrome, through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
// Four pages printed; the screen media type shows a fifth paragraph on a page of its own.
const PAGES = `<style>div{break-after:page}.s{display:none}@media screen{.s{display:block;break-before:page}}</style>
<div>one</div><div>two</div><div>three</div><p>four</p><p class="s">five</p>`;
const SIZED = "<style>@page{size:100mm 100mm}body{background:#c00}</style><p>one</p>";
const mm = (points: string) => Math.round((Number(points) * 25.4) / 72);

it("says a browser that is not Chromium makes no PDF", async () => {
  const pdf = pdfOptionTools(upstream().tools.browserTools).find((t) => t.schema.name === "browser_pdf_save");
  const page = { pdf: () => Promise.reject(new Error("PDF generation is only supported for Headless Chromium")) };
  const { handle } = pdf as unknown as { handle(context: object, params: object, response: object): Promise<unknown> };
  const tab = async () => ({
    page,
    modalStates: () => [],
    raceAgainstNewModalState: (action: () => Promise<void>) => action(),
  });
  await expect(handle({ ensureTab: tab }, {}, {})).rejects.toThrow("makes a PDF only in a Chromium browser");
});

describe.skipIf(reason !== undefined)(reason ? `PDF options (skipped: ${reason})` : "PDF options", () => {
  it("prints with the options, refuses bad ones, and gives the page back its media type", async () => {
    const [sb, pages] = [sandbox(), await htmlPages()];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--headless", "--user-data-dir", join(sb.home, "profile")],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "pdf-chrome", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
      sb.cleanup();
    });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
      return { text, error: Boolean(res.isError) };
    };
    /** "<pages> <width>x<height>" of the PDF the call saved, its first page in millimeters. */
    let bytes = 0;
    const pdf = async (args: Record<string, unknown>) => {
      const res = await call("browser_pdf_save", { filename: "out.pdf", ...args });
      expect(res.error, res.text).toBe(false);
      const text = readFileSync(join(sb.home, "out.pdf"), "latin1");
      bytes = text.length;
      const box = /\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/.exec(text)!;
      return `${text.match(/\/Type\s*\/Page(?!s)/g)!.length} ${mm(box[1]!)}x${mm(box[2]!)}`;
    };
    // No options prints as upstream does: no background, and the paper format over the CSS size.
    expect((await call("browser_navigate", { url: pages.url(SIZED) })).error).toBe(false);
    expect(await pdf({})).toBe("1 216x279");
    const plain = bytes;
    expect(await pdf({ printBackground: true })).toBe("1 216x279");
    expect(bytes).toBeGreaterThan(plain);
    expect(await pdf({ preferCSSPageSize: true })).toBe("1 100x100");
    expect((await call("browser_navigate", { url: pages.url(PAGES) })).error).toBe(false);
    expect(await pdf({ format: "A4", landscape: true, pageRanges: "2-3" })).toBe("2 297x210");
    expect(await pdf({ margin: { top: ".5in", left: "1CM" } })).toBe("4 216x279");
    expect(await pdf({ media: "screen" })).toBe("5 216x279");
    expect(await pdf({})).toBe("4 216x279");
    // A media type the agent set stays once a PDF printed in another.
    expect((await call("browser_emulate_media", { media: "screen" })).error).toBe(false);
    expect(await pdf({ media: "print" })).toBe("4 216x279");
    expect(await pdf({})).toBe("5 216x279");
    for (const [bad, said] of [
      [{ scale: 3 }, "scale is at most 2"],
      [{ pageRanges: "2-x" }, "page ranges like"],
      [{ pageRanges: "1, 5-2" }, "each from a page to the same or a later one"],
      [{ format: "A9" }, "format"],
      [{ margin: { top: "1 parsec" } }, "a length like"],
    ] as const) {
      const res = await call("browser_pdf_save", bad);
      expect(res.error).toBe(true);
      expect(res.text).toContain(said);
    }
  }, 120_000);
});
