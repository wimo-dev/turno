import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { PageActivity } from "../src/page-activity.js";

/**
 * The bookkeeping of `page-activity.ts` with a fake CDP session (the Chrome runs are in
 * page-activity-chrome.test.ts): a frame detached while a read runs leaves no entry behind, even
 * when it answered that read before its parent did.
 */

interface Node {
  frame: { id: string; loaderId: string };
  childFrames?: Node[];
}

/** A tab's CDP session: one frame tree, every read answers at once but for the frames held. */
class FakeCdp extends EventEmitter {
  tree: Node = { frame: { id: "top", loaderId: "L-top" } };
  /** Frames whose read waits until released. */
  readonly held = new Set<string>();
  readonly waiting = new Map<string, () => void>();
  private readonly contexts = new Map<number, string>();

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (method === "Page.getFrameTree") return { frameTree: structuredClone(this.tree) };
    if (method === "Page.createIsolatedWorld") {
      const id = this.contexts.size + 1;
      this.contexts.set(id, params.frameId as string);
      return { executionContextId: id };
    }
    if (method === "Runtime.evaluate") {
      const frame = this.contexts.get(params.contextId as number)!;
      if (this.held.has(frame)) await new Promise<void>((resolve) => this.waiting.set(frame, resolve));
      return { result: { value: { last: 0, count: 0 } } };
    }
    return {};
  }

  release(frame: string): void {
    this.held.delete(frame);
    this.waiting.get(frame)?.();
    this.waiting.delete(frame);
  }
}

function fakePage(cdp: FakeCdp): Page {
  const main = { url: () => "http://top.test/" };
  return {
    isClosed: () => false,
    context: () => ({ newCDPSession: async () => cdp }),
    frames: () => [main],
    mainFrame: () => main,
    on() {},
    once() {},
    off() {},
  } as unknown as Page;
}

/** The frame ids the reader keeps counts for. */
function counted(activity: PageActivity, page: Page): string[] {
  const watch = (activity as unknown as { watches: WeakMap<Page, { counted: Map<string, unknown> }> }).watches.get(
    page,
  );
  return [...(watch?.counted.keys() ?? [])].sort();
}

const tick = () => new Promise((r) => setImmediate(r));

describe("page activity bookkeeping", () => {
  it("keeps no entry for a frame detached while a read runs, though it answered before its parent", async () => {
    const cdp = new FakeCdp();
    const page = fakePage(cdp);
    const activity = new PageActivity();
    cdp.tree = { frame: { id: "top", loaderId: "L-top" }, childFrames: [{ frame: { id: "c0", loaderId: "L-c0" } }] };
    await activity.arm(page);
    expect(counted(activity, page)).toEqual(["c0", "top"]);

    for (let i = 1; i <= 10; i++) {
      const child = `c${i}`;
      cdp.tree = {
        frame: { id: "top", loaderId: "L-top" },
        childFrames: [{ frame: { id: child, loaderId: `L-${child}` } }],
      };
      // The child answers; the parent's read waits.
      cdp.held.add("top");
      const read = activity.since(page, 0);
      while (!cdp.waiting.has("top")) await tick();
      // The child goes before the parent answers.
      cdp.tree = { frame: { id: "top", loaderId: "L-top" } };
      cdp.emit("Page.frameDetached", { frameId: child });
      cdp.release("top");
      expect(await read).toBeUndefined();
      expect(counted(activity, page)).toEqual(["top"]);
    }

    // A frame detached before a read began, whose detach event never came, is dropped as well.
    await activity.since(page, 0);
    expect(counted(activity, page)).toEqual(["top"]);
  });
});
