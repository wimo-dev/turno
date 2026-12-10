import { describe, expect, it } from "vitest";
import { BATCH_HINT, BatchHints } from "../src/batch-hint.js";

describe("the hint toward browser_batch", () => {
  it("comes once per session, on the third navigation since its last batch", () => {
    const hints = new BatchHints();
    const navigate = (session: string) => hints.after(session, "browser_navigate");
    expect(navigate("a")).toBeUndefined();
    expect(hints.after("a", "browser_snapshot")).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    expect(navigate("b")).toBeUndefined();
    expect(navigate("a")).toBe(BATCH_HINT);
    expect(navigate("a")).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    expect(navigate("a")).toBeUndefined();
    // Another session counts on its own.
    expect(navigate("b")).toBeUndefined();
    expect(navigate("b")).toBe(BATCH_HINT);
  });

  it("starts counting again after a batch, and never comes to a session that batches", () => {
    const hints = new BatchHints();
    hints.after("a", "browser_navigate");
    hints.after("a", "browser_navigate");
    expect(hints.after("a", "browser_batch")).toBeUndefined();
    expect(hints.after("a", "browser_navigate")).toBeUndefined();
    expect(hints.after("a", "browser_navigate")).toBeUndefined();
    expect(hints.after("a", "browser_navigate")).toBe(BATCH_HINT);
  });
});
