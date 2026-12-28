import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TurnoTool } from "./tools.js";
import { coveredLine, takeCovered } from "./capture-mask.js";
import { type ToolSchema, upstream } from "./upstream.js";
import { checkWrite } from "./workspace-files.js";

export const SAVE_TOOL = "browser_save_page";

/**
 * What the host gives browser_save_page: the masking of every result, a new read of the page's
 * cookies and storage (values set since the last call), the `pdf` capability, the write roots.
 */
export interface SaveAccess {
  redact(text: string): string;
  refresh(): Promise<void>;
  pdf: boolean;
  roots: string[];
}

function saveSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_save_page",
    title: "Save the page to files",
    description:
      "Save the current tab into one new folder: screenshot.png, page.html (masked as a result is) and page.pdf (Chromium only), and return the paths. To read a page use browser_snapshot or browser_read.",
    inputSchema: z.object({
      label: z
        .string()
        .regex(/^[A-Za-z0-9._-]{1,40}$/, "letters, digits, . _ -, at most 40")
        .optional(),
      fullPage: z.boolean().optional().describe("Screenshot of the whole scrollable page (default: the viewport)"),
    }),
    type: "readOnly",
  };
}

/** What is wrong with these arguments, in the tool's own words; undefined when nothing is. */
export function saveOptionsProblem(given: Record<string, unknown>): string | undefined {
  const parsed = saveSchema().inputSchema.safeParse(given);
  const { issues = [] } = (parsed.success ? {} : parsed.error) as { issues?: { path: unknown[]; message: string }[] };
  return issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") || undefined;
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
      if (!page || !ctx.save)
        return {
          content: [{ type: "text", text: "### Error\nThere is no page to save. Open one with browser_navigate." }],
          isError: true,
        };
      const out = resolve(upstream().tools.outputDir({ config: ctx.config, cwd: ctx.clientInfo.cwd }));
      const label = typeof params.label === "string" ? `-${params.label}` : "";
      const dir = join(out, `page-${new Date().toISOString().replace(/[:.]/g, "-")}${label}`);
      // A new folder: one there already, or a link with its name, fails instead of being written through.
      mkdirSync(out, { recursive: true });
      mkdirSync(dir);
      await checkWrite(join(dir, "page.html"), ctx.save.roots);
      // `wx`: a new file only, never one that is there (or a link) already.
      const write = (name: string, data: string | Buffer) => {
        writeFileSync(join(dir, name), data, { flag: "wx" });
        return join(dir, name);
      };
      const html = await page.content();
      await ctx.save.refresh();
      takeCovered(page);
      const shot = write("screenshot.png", await page.screenshot({ fullPage: params.fullPage === true }));
      const covered = takeCovered(page);
      const source = write("page.html", ctx.save.redact(html));
      let pdf = "not saved: the server's pdf capability is off";
      if (ctx.save.pdf)
        try {
          pdf = write("page.pdf", await page.pdf());
        } catch (error) {
          pdf = `not saved: ${(error as Error).message.split("\n")[0]}`;
        }
      const lines = [
        `Folder: ${dir}`,
        `- Screenshot: ${shot} (${covered ? `${coveredLine(covered)} Other text in it is not masked` : "not masked"})`,
        `- HTML: ${source}`,
        `- PDF: ${pdf}`,
      ];
      return { content: [{ type: "text", text: `### Result\n${lines.join("\n")}` }] };
    },
  };
}
