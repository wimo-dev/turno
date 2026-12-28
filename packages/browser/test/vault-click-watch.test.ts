import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { VaultClickWatches } from "../src/vault-click-watch.js";

describe("vault click watches", () => {
  it("replaces the watch and its listener on every index change", async () => {
    const page = new EventEmitter();
    const watches = new VaultClickWatches();
    const disposed = vi.fn();
    for (let n = 0; n < 20; n++) {
      await watches.replace(page, "session", String(n), () => ({ dispose: disposed }));
      expect(watches.size).toBe(1);
      expect(page.listenerCount("close")).toBe(1);
    }
    expect(disposed).toHaveBeenCalledTimes(19);
    page.emit("close");
    expect(watches.size).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
  });
});
