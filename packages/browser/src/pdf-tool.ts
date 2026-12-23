import type { Page } from "patchright-core";
import { overlay } from "./human-input.js";
import { type UpstreamTool, type Zod, upstream } from "./upstream.js";

// browser_pdf_save with Chrome's print options: upstream's tool on a page whose `pdf()` takes them.
type Handle = (context: object, params: Record<string, unknown>, response: unknown, signal?: AbortSignal) => unknown;

const FORMATS = ["Letter", "Legal", "Tabloid", "Ledger", "A0", "A1", "A2", "A3", "A4", "A5", "A6"] as const;
const LENGTH = /^(\d+(\.\d*)?|\.\d+)(px|in|cm|mm)?$/i;
const RANGE = "[1-9]\\d*(\\s*-\\s*[1-9]\\d*)?";
const RANGES = new RegExp(`^\\s*${RANGE}(\\s*,\\s*${RANGE})*\\s*$`);
const PAGES = 'page ranges like "1-5, 8", each from a page to the same or a later one';
const ordered = (v: string) => v.split(",").every((r) => +r.split("-")[0]! <= +(r.split("-")[1] ?? r));

const emulated = new WeakMap<Page, "print" | "screen" | null>();

function options() {
  const { z } = upstream().utils;
  const opt = (type: ReturnType<Zod["boolean"]>, what: string) => type.optional().describe(what);
  const length = z.string().regex(LENGTH, "a length like 1cm, 10mm, 0.5in or 20px").optional();
  return {
    format: opt(z.enum(FORMATS), "Paper format (default Letter)"),
    landscape: opt(z.boolean(), "Landscape orientation (default false)"),
    printBackground: opt(z.boolean(), "Print background colors and images (default false)"),
    preferCSSPageSize: opt(z.boolean(), "A page size the page's CSS sets wins over format (default false)"),
    margin: opt(z.object({ top: length, right: length, bottom: length, left: length }), "Margins, like 1cm or 20px"),
    scale: opt(z.number().min(0.1, "scale is at least 0.1").max(2, "scale is at most 2"), "Scale (default 1)"),
    pageRanges: opt(z.string().regex(RANGES, PAGES).refine(ordered, { message: PAGES }), "Pages (default all)"),
    media: opt(z.enum(["print", "screen"]), "CSS media type the page prints in (default print)"),
  };
}

/** What is wrong with these print options, in the tool's own words; undefined when nothing is. */
export function pdfOptionsProblem(given: Record<string, unknown>): string | undefined {
  const parsed = upstream().utils.z.object(options()).safeParse(given);
  const { issues = [] } = (parsed.success ? {} : parsed.error) as { issues?: { path: unknown[]; message: string }[] };
  return issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") || undefined;
}

/** `media` holds while the page prints; then the page has what browser_emulate_media last set (`emulated`). */
async function print(page: Page, params: Record<string, unknown>): Promise<Buffer> {
  const { filename: _file, media, ...rest } = params;
  if (media) await page.emulateMedia({ media: media as "print" | "screen" });
  try {
    return await page.pdf(rest);
  } catch (error) {
    if (!/only supported for Headless Chromium/.test(String(error))) throw error;
    throw new Error("browser_pdf_save makes a PDF only in a Chromium browser (Chrome, Edge, Brave, Chromium)");
  } finally {
    if (media) await page.emulateMedia({ media: emulated.get(page) ?? null });
  }
}

/** browser_route without the fields turno refuses (`routeRefusal` in agent-code.ts): both fetch the request from Node, outside the browser and its pace. */
export function withoutRefusedRouteFields<T extends UpstreamTool>(tools: readonly T[]): T[] {
  return tools.map((tool) =>
    tool.schema.name === "browser_route"
      ? {
          ...tool,
          schema: { ...tool.schema, inputSchema: tool.schema.inputSchema.omit({ upstream: true, allowOrigin: true }) },
        }
      : tool,
  );
}

/** The stock tools with browser_pdf_save's options, and browser_emulate_media noting the media type it sets. */
export function pdfOptionTools<T extends UpstreamTool>(tools: readonly T[]): T[] {
  return tools.map((tool) => {
    const original = (tool as unknown as { handle: Handle }).handle;
    // Upstream's handler, on a tab whose page has `over(page)` in place of its own methods.
    const on =
      (over: (page: Page, params: Record<string, unknown>) => Record<string, unknown>): Handle =>
      (context, params, response, signal) => {
        const c = context as { ensureTab(...args: unknown[]): Promise<{ page: Page }> };
        const ensureTab = async (...args: unknown[]) => {
          const tab = await c.ensureTab(...args);
          return overlay(tab, { page: overlay(tab.page, over(tab.page, params)) });
        };
        return original(overlay(context, { ensureTab }), params, response, signal);
      };
    const emulateMedia = (page: Page) => async (o: { media?: "print" | "screen" | null }) => {
      await page.emulateMedia(o);
      if (o.media !== undefined) emulated.set(page, o.media);
    };
    if (tool.schema.name === "browser_emulate_media")
      return { ...tool, handle: on((page) => ({ emulateMedia: emulateMedia(page) })) };
    if (tool.schema.name !== "browser_pdf_save") return tool;
    const handle = on((page, p) => ({ pdf: () => print(page, p) }));
    return { ...tool, schema: { ...tool.schema, inputSchema: tool.schema.inputSchema.extend(options()) }, handle };
  });
}
