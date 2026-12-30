import type { Page } from "patchright-core";
import { sections, textOf } from "./batch.js";
import { compactSnapshot, readPart, shortenPart, snapshotYaml } from "./snapshot-compact.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

/**
 * `browser_read`: one part of the current page by ref, or the whole page as upstream writes it.
 * Snapshots are compact, and a long page's snapshot is a table of contents
 * (`snapshot-compact.ts`); this is how the model reads the rest. It takes a fresh snapshot each
 * time, so it reads the page as it is now; refs are upstream's and do not change.
 *
 * With `text: true` it returns the page's text instead (`pageText`): turno reads it itself, in
 * Patchright's isolated script world or stock Playwright's locator text methods, so
 * it runs no script of the agent, marks no origin (`agent-code.ts`), and a getter the page
 * overrides does not change it. The result goes through the same masking as every other result.
 */

/** How long a target has to be on the page for a text read. */
const TARGET_MS = 5_000;

/**
 * The text of an element, or of the page's body, as `turno-browser do read` prints it: its
 * `innerText` (its `textContent` where nothing is laid out, as in read mode), with trailing spaces
 * and runs of blank lines trimmed. It runs in the page's isolated world.
 */
function pageText(element: Element | undefined): string {
  const node = element || document.body || document.documentElement;
  if (!node) return "";
  const text =
    // biome-ignore lint/performance/useDomNodeTextContent: the visible text is the point here
    typeof (node as HTMLElement).innerText === "string" ? (node as HTMLElement).innerText : node.textContent;
  return String(text || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** `pageText`'s trimming, for text read in Node. */
function tidy(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The same text on Camoufox, which runs on stock Playwright: its evaluate takes no isolated-world
 * argument, but `innerText()` and `textContent()` run in Playwright's utility world, so a getter
 * or prototype the page overrides does not change what they return. Before it reads, Playwright
 * dispatches two DOM events (`__playwright_reset_targets__` on the document,
 * `__playwright_mark_target__` on the element), as for any locator action, and a listener of the
 * page runs inside that dispatch: the page can see the read and change its text just before it.
 * Every text accessor of stock Playwright's client does this (`innerText`, `textContent`, and the
 * same on an element handle); the ones that do not dispatch them run in the page's own world. The page is the
 * first body (`document.body`), or the root element when there is none; an element that is not
 * HTML (an SVG part) has no innerText and gives its textContent.
 */
async function stockText(page: Page, target: string): Promise<string> {
  const locator = target
    ? page.locator(`aria-ref=${target}`).first()
    : page.locator(":root, :root > body:first-of-type").last();
  try {
    // biome-ignore lint/performance/useDomNodeTextContent: the visible text is the point here
    return tidy(await locator.innerText({ timeout: TARGET_MS }));
  } catch (error) {
    if (!/Node is not an HTMLElement/.test((error as Error).message ?? "")) throw error;
    return tidy((await locator.textContent({ timeout: TARGET_MS })) ?? "");
  }
}

/** The text of the page or of `target` on it, read without a script of the agent. */
async function readText(page: Page, target: string, engine: string | undefined): Promise<string> {
  if (engine === "camoufox" || engine === "webkit") return await stockText(page, target);
  if (!target) return await page.evaluate(pageText, undefined, { isolatedContext: true });
  const locator = page.getByRef(target).first();
  return await locator.evaluate(pageText, undefined, { timeout: TARGET_MS, isolatedContext: true });
}

function readSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_read",
    title: "Read part of the page",
    description: [
      "Read one part of the current page by its ref: a heading's part (up to the next heading of its level), a landmark, a list, a table or any element.",
      "Use it when a snapshot is a table of contents of a long page, or to read a part in full.",
      "Without target it reads the whole page. With full: true the part comes as the browser wrote it, every wrapper, ref and link destination included; otherwise it is compact like a snapshot.",
      "With text: true it returns the visible text of the page (or of the target element) as a JSON string, without refs: for reading prose. It runs no script of yours; use a snapshot to find what to act on.",
    ].join(" "),
    inputSchema: z.object({
      target: z.string().optional().describe("The ref of the part to read, from a snapshot or a table of contents"),
      full: z.boolean().optional().describe("Return the part uncompacted (default false)"),
      text: z
        .boolean()
        .optional()
        .describe(
          "Return the visible text (innerText) of the page or the target element instead of its snapshot (default false)",
        ),
    }),
    type: "readOnly",
  };
}

/** The tool. Its schema is built on first use, so importing the registry does not load the bundle. */
export function readTool(): TurnoTool {
  let schema: ToolSchema | undefined;
  return {
    get schema() {
      schema ??= readSchema();
      return schema;
    },
    async handle(ctx, params) {
      const stock = ctx.stock;
      if (!stock) throw new Error("browser_read needs the browser host");
      const target = typeof params.target === "string" ? params.target.trim() : "";
      const full = params.full === true;
      if (params.text === true) {
        const page = stock.currentPage();
        if (!page) return failure("There is no page to read. Open one with browser_navigate.");
        let text: string;
        try {
          text = await readText(page, target, ctx.engine);
        } catch (error) {
          const message = (error as Error).message ?? String(error);
          if (target && /Timeout \d+ms exceeded/.test(message))
            return failure(`No element on the page has the ref ${target} now. Take a snapshot for the current refs.`);
          return failure(message);
        }
        return { content: [{ type: "text", text: `### Result\n${JSON.stringify(text)}` }] };
      }
      const snap = await stock.call("browser_snapshot", {}, { snapshot: true });
      if (snap.isError) return snap;
      const parts = sections(textOf(snap));
      const yaml = snapshotYaml(textOf(snap));
      if (yaml === undefined) return snap;
      let body: string;
      if (target) {
        const part = readPart(yaml, target);
        if (part === undefined)
          return {
            content: [
              {
                type: "text",
                text: `### Error\nNo element on the page has the ref ${target} now. Take a snapshot for the current refs.`,
              },
            ],
            isError: true,
          };
        body = full ? part : shortenPart(compactSnapshot(part));
      } else body = full ? yaml : compactSnapshot(yaml);
      const out: string[] = [];
      for (const title of ["Open tabs", "Page", "Modal state"]) {
        const text = parts.get(title);
        if (text) out.push(`### ${title}`, text);
      }
      out.push("### Snapshot", "```yaml", body, "```");
      return { content: [{ type: "text", text: out.join("\n") }] };
    },
  };
}

function failure(text: string) {
  return { content: [{ type: "text" as const, text: `### Error\n${text}` }], isError: true };
}
