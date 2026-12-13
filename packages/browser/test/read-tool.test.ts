import { describe, expect, it } from "vitest";
import { readTool } from "../src/read-tool.js";

type TurnoContext = Parameters<ReturnType<typeof readTool>["handle"]>[0];

/** A context whose browser has no page: what browser_read's text needs before it reads. */
function context(engine: string): TurnoContext {
  const stock = {
    schemas: new Map(),
    call: () => Promise.reject(new Error("no stock call expected")),
    currentPage: () => undefined,
  };
  return { engine, stock } as unknown as TurnoContext;
}

function textOf(result: unknown): string {
  return ((result as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

describe("browser_read text", () => {
  it("is refused on Camoufox, saying what to use instead", async () => {
    const result = await readTool().handle(context("camoufox"), { text: true });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toMatch(/not available with the Camoufox engine/);
    expect(textOf(result)).toContain("Use browser_snapshot, or browser_read without text.");
  });

  it("says when there is no page to read", async () => {
    const result = await readTool().handle(context("chrome"), { text: true });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toMatch(/There is no page to read/);
  });
});
