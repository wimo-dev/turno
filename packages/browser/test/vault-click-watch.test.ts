import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { addIdentity } from "../src/identities.js";
import { indexStamp, vaultSetSubmit } from "../src/vault.js";
import { sandbox } from "./helpers/sandbox.js";
import { VaultClickWatches } from "../src/vault-click-watch.js";

describe("vault click watches", () => {
  it("replaces the watch and its listener on every index change", async () => {
    const page = new EventEmitter();
    const watches = new VaultClickWatches();
    const disposed = vi.fn();
    const sb = sandbox();
    try {
      addIdentity("work", sb.env);
      for (let n = 0; n < 20; n++) {
        vaultSetSubmit("work", n % 2 ? "auto" : "confirm", { env: sb.env });
        const stamp = indexStamp("work", sb.env);
        await watches.replace(page, "session", stamp, () => ({ dispose: disposed }));
        expect(watches.size).toBe(1);
        expect(page.listenerCount("close")).toBe(1);
      }
      expect(disposed).toHaveBeenCalledTimes(19);
      page.emit("close");
      expect(watches.size).toBe(0);
      expect(page.listenerCount("close")).toBe(0);
    } finally {
      sb.cleanup();
    }
  });
});
