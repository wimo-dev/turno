import { describe, expect, it } from "vitest";
import { listOnceMore } from "../src/host.js";

const CLOSED = "browserBackend.callTool: Target page, context or browser has been closed";
const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(isError ? { isError } : {}),
});

function runs(...outcomes: (ReturnType<typeof text> | Error)[]) {
  let n = 0;
  const run = async () => {
    const next = outcomes[n++];
    if (next instanceof Error) throw next;
    return next as ReturnType<typeof text>;
  };
  return { run, count: () => n };
}

describe("a tab that closes while the tabs are listed", () => {
  it("lists once more, whether the closed tab came back as an error or was thrown", async () => {
    const result = runs(text(`### Error\nError: ${CLOSED}`, true), text("- 0: (current) [Home]"));
    expect(await listOnceMore("browser_tabs", { action: "list" }, result.run, () => true)).toEqual(
      text("- 0: (current) [Home]"),
    );
    expect(result.count()).toBe(2);
    const thrown = runs(new Error(CLOSED), text("- 0: (current) [Home]"));
    expect((await listOnceMore("browser_tabs", {}, thrown.run, () => true)).content[0]?.text).toContain("Home");
  });

  it("returns a second failure as it is, and never runs again once the browser closed", async () => {
    const twice = runs(text(CLOSED, true), text(CLOSED, true), text("never"));
    expect((await listOnceMore("browser_tabs", { action: "list" }, twice.run, () => true)).isError).toBe(true);
    expect(twice.count()).toBe(2);
    const gone = runs(text(CLOSED, true), text("never"));
    expect((await listOnceMore("browser_tabs", { action: "list" }, gone.run, () => false)).isError).toBe(true);
    expect(gone.count()).toBe(1);
    await expect(listOnceMore("browser_tabs", {}, runs(new Error(CLOSED)).run, () => false)).rejects.toThrow(CLOSED);
  });

  it("runs any other call, a tab it opens or closes too, one time", async () => {
    for (const [name, args] of [
      ["browser_tabs", { action: "close" }],
      ["browser_tabs", { action: "new" }],
      ["browser_click", {}],
    ] as const) {
      const once = runs(text(CLOSED, true), text("never"));
      expect((await listOnceMore(name, args, once.run, () => true)).isError).toBe(true);
      expect(once.count()).toBe(1);
    }
  });
});
