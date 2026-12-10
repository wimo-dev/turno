import { describe, expect, it } from "vitest";
import { BatchHints, batchHint } from "../src/batch-hint.js";

const find = () => "browser_find" as const;

describe("the hint toward browser_batch", () => {
  it("comes once per session, on the third successful navigation since its last batch", () => {
    const hints = new BatchHints();
    const navigate = (session: string, ok = true) => hints.after(session, "browser_navigate", ok, find);
    expect(navigate("a")).toBeUndefined();
    expect(hints.after("a", "browser_snapshot", true, find)).toBeUndefined();
    expect(navigate("a", false)).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    expect(navigate("b")).toBeUndefined();
    expect(navigate("a")).toBe(batchHint("browser_find"));
    expect(navigate("a")).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    // Another session counts on its own.
    expect(navigate("b")).toBeUndefined();
    expect(navigate("b")).toBe(batchHint("browser_find"));
  });

  it("starts counting again after a batch, failed or not, and anew once the session ended", () => {
    const hints = new BatchHints();
    const navigate = () => hints.after("a", "browser_navigate", true, find);
    navigate();
    navigate();
    expect(hints.after("a", "browser_batch", false, find)).toBeUndefined();
    navigate();
    navigate();
    expect(navigate()).toBe(batchHint("browser_find"));
    hints.forget("a");
    navigate();
    navigate();
    expect(navigate()).toBe(batchHint("browser_find"));
  });

  it("names only a reading tool the server allows, and none when it allows neither", () => {
    expect(batchHint("browser_find")).toContain('{"tool": "browser_find", "arguments": {"text"');
    expect(batchHint("browser_evaluate")).toContain('{"tool": "browser_evaluate", "arguments": {"function"');
    expect(batchHint("browser_evaluate")).not.toContain("browser_find");
    const none = batchHint(undefined);
    expect(none).not.toMatch(/browser_find|browser_evaluate|reads/);
    expect(none).toContain("browser_batch opens them all in one call");
  });
});
