import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

/**
 * `browser_save_page`: the current tab as a screenshot, its HTML and a PDF, in one new folder of
 * the output folder (`<output>/page-<time>[-<label>]`), in one call. The HTML is the page as the
 * browser holds it now (`page.content()`, read by Playwright: no script of the agent runs, and
 * no origin is marked), with every value the redactor knows (the vault's, a
 * sensitive field's, a masked URL token) masked as a result masks it, before it is written. The
 * screenshot and the PDF show the page as `browser_take_screenshot` and `browser_pdf_save` do. A
 * PDF the browser cannot make (only Chromium makes one) is left out, and the result says why.
 */

const LABEL = /^[A-Za-z0-9._-]{1,40}$/;

/** The folder of one save: the time to the millisecond, then the label. */
export function saveFolderName(now: Date, label?: string): string {
  return `page-${now.toISOString().replace(/[:.]/g, "-")}${label ? `-${label}` : ""}`;
}

function saveSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_save_page",
    title: "Save the page to files",
    description: [
      "Save the current tab into one new folder: screenshot.png, page.html (the page's HTML as it is now, with vault and sensitive values masked) and page.pdf (Chromium only).",
      "Returns the folder and each file's path. Use it to keep a record of a page; read the page with browser_snapshot or browser_read.",
    ].join(" "),
    inputSchema: z.object({
      label: z
        .string()
        .regex(LABEL, "letters, digits, dot, dash or underscore, at most 40")
        .optional()
        .describe("A word added to the folder's name"),
      fullPage: z.boolean().optional().describe("Screenshot of the whole scrollable page (default: the viewport)"),
    }),
    type: "readOnly",
  };
}

export function savePageTool(): TurnoTool {
  let schema: ToolSchema | undefined;
  return {
    get schema() {
      schema ??= saveSchema();
      return schema;
    },
    async handle(ctx, params) {
      const page = ctx.stock?.currentPage();
      if (!page)
        return {
          content: [{ type: "text", text: "### Error\nThere is no page to save. Open one with browser_navigate." }],
          isError: true,
        };
      const out = resolve(upstream().tools.outputDir({ config: ctx.config, cwd: ctx.clientInfo.cwd }));
      const dir = join(out, saveFolderName(new Date(), typeof params.label === "string" ? params.label : undefined));
      mkdirSync(dir, { recursive: true });
      // `wx`: a new file only, never one that is there (or a link) already.
      const write = (name: string, data: string | Buffer) => {
        writeFileSync(join(dir, name), data, { flag: "wx" });
        return join(dir, name);
      };
      const html = await page.content();
      const shot = write("screenshot.png", await page.screenshot({ fullPage: params.fullPage === true }));
      const masked = ctx.vault ? " (values the vault and sensitive fields hold are masked)" : "";
      const source = write("page.html", ctx.vault ? ctx.vault.redactor.text(html) : html);
      let pdf: string;
      try {
        pdf = write("page.pdf", await page.pdf());
      } catch (error) {
        pdf = `not saved: ${(error as Error).message.split("\n")[0]}`;
      }
      const lines = [`Folder: ${dir}`, `- Screenshot: ${shot}`, `- HTML: ${source}${masked}`, `- PDF: ${pdf}`];
      return { content: [{ type: "text", text: `### Result\n${lines.join("\n")}` }] };
    },
  };
}
