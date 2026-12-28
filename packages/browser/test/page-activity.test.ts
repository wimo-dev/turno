import { EventEmitter } from "node:events";
import { createContext, runInContext } from "node:vm";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { PageActivity } from "../src/page-activity.js";

/**
 * What `page-activity.ts` keeps on the host, with fake CDP sessions (the Chrome runs are in
 * page-activity-chrome.test.ts): only the tab's total and its live sessions, and each input
 * counted once, whatever detaches, navigates or reads at the same time. Each document's
 * listeners' world is a `vm` context that runs the reader's own page script.
 */

interface Node {
  frame: { id: string; loaderId: string };
  childFrames?: Node[];
}

/** A document's listeners' world: the reader's page script runs in it, with no binding yet. */
class Doc {
  private readonly listeners: ((e: { isTrusted: boolean }) => void)[] = [];
  readonly world = createContext({
    window: { addEventListener: (_type: string, fn: (e: { isTrusted: boolean }) => void) => this.listeners.push(fn) },
  });
  constructor(source: string | undefined) {
    // The script registered for every new document runs as it starts.
    if (source) this.run(source);
  }
  run(source: string): unknown {
    return JSON.parse(JSON.stringify(runInContext(source, this.world)));
  }
  /** A trusted pointerdown: each event type has its own listener, one is enough. */
  input(): void {
    this.listeners[0]!({ isTrusted: true });
  }
}

const tick = () => new Promise((r) => setImmediate(r));

/** A target's CDP session: its frames, each with its current document. */
class FakeCdp extends EventEmitter {
  /** The frame tree, by frame id; each frame's current document. */
  tree: Node;
  readonly docs = new Map<string, Doc>();
  /** The next read of these frames waits until released (once each). */
  readonly held = new Set<string>();
  readonly waiting = new Map<string, () => void>();
  /** Runs once, after the next Page.getFrameTree answers. */
  afterTree: (() => void) | undefined;
  private readonly contexts = new Map<number, Doc>();
  private next = 1;
  /** The script registered for every new document. */
  private source: string | undefined;

  constructor(root: string) {
    super();
    this.tree = { frame: { id: root, loaderId: `L-${root}` } };
    this.docs.set(root, new Doc(undefined));
  }

  /** A frame commits a new document. */
  commit(frame: string): void {
    this.docs.set(frame, new Doc(this.source));
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (method === "Page.getFrameTree") {
      const frameTree = structuredClone(this.tree);
      const after = this.afterTree;
      this.afterTree = undefined;
      after?.();
      return { frameTree };
    }
    // The world belongs to the frame's document as it is now.
    if (method === "Page.addScriptToEvaluateOnNewDocument") {
      this.source = params.source as string;
      for (const doc of this.docs.values()) doc.run(this.source);
      return { identifier: "1" };
    }
    if (method === "Page.createIsolatedWorld") {
      const id = this.next++;
      this.contexts.set(id, this.docs.get(params.frameId as string)!);
      return { executionContextId: id };
    }
    if (method === "Runtime.evaluate") {
      const doc = this.contexts.get(params.contextId as number)!;
      const frame = [...this.docs].find(([, d]) => d === doc)?.[0];
      if (frame && this.held.delete(frame)) await new Promise<void>((resolve) => this.waiting.set(frame, resolve));
      return { result: { value: doc.run(params.expression as string) } };
    }
    return {};
  }

  /** The person's input in a document that has no binding yet. */
  input(frame: string): void {
    this.docs.get(frame)!.input();
  }

  release(frame: string): void {
    this.waiting.get(frame)?.();
    this.waiting.delete(frame);
  }
}

/** A tab: its own session and a session per child frame of another site. */
class FakePage extends EventEmitter {
  readonly main = { url: () => "http://top.test/" };
  readonly children = new Map<object, FakeCdp>();
  constructor(readonly top: FakeCdp) {
    super();
  }
  isClosed(): boolean {
    return false;
  }
  context() {
    return {
      newCDPSession: async (target: unknown) => (target === this ? this.top : this.children.get(target as object)!),
    };
  }
  frames() {
    return [this.main, ...this.children.keys()];
  }
  mainFrame() {
    return this.main;
  }
  /** A frame of another site, with a session of its own. */
  addChild(name: string, cdp: FakeCdp): object {
    const frame = { url: () => `http://${name}.test/` };
    this.children.set(frame, cdp);
    this.emit("framenavigated", frame);
    return frame;
  }
  removeChild(frame: object): void {
    const cdp = this.children.get(frame)!;
    this.children.delete(frame);
    cdp.emit("Page.frameDetached", { frameId: cdp.tree.frame.id });
    this.emit("framedetached", frame);
  }
}

/** All the host keeps for a tab. */
function kept(activity: PageActivity, page: FakePage) {
  const watch = (activity as unknown as { watches: WeakMap<object, Record<string, unknown>> }).watches.get(page)!;
  return { keys: Object.keys(watch).sort(), sessions: (watch.frames as Map<unknown, unknown>).size };
}

describe("page activity on the host", () => {
  it("keeps nothing of a child session detached while a read runs, and counts its input once", async () => {
    const page = new FakePage(new FakeCdp("top"));
    const activity = new PageActivity();
    await activity.arm(page as unknown as Page);
    for (let i = 0; i < 10; i++) {
      const child = new FakeCdp(`child${i}`);
      const inner = `inner${i}`;
      child.tree.childFrames = [{ frame: { id: inner, loaderId: `L-${inner}` } }];
      child.commit(inner);
      const frame = page.addChild(`child${i}`, child);
      await tick();
      child.input(inner);
      // The child session answers; the top one waits; the child goes; the top one answers.
      page.top.held.add("top");
      const read = activity.since(page as unknown as Page, 0);
      while (!page.top.waiting.has("top")) await tick();
      page.removeChild(frame);
      await tick();
      page.top.release("top");
      expect((await read)?.count).toBe(1);
      expect(kept(activity, page)).toEqual({ keys: ["frames", "handed", "top", "total"], sessions: 0 });
    }
    expect(await activity.since(page as unknown as Page, 0)).toBeUndefined();
  });

  it("counts an input once when two reads overlap", async () => {
    const page = new FakePage(new FakeCdp("top"));
    const activity = new PageActivity();
    await activity.arm(page as unknown as Page);
    // Read A holds on the top frame; a local frame with an input appears; read B runs through.
    page.top.held.add("top");
    const a = activity.since(page as unknown as Page, 0);
    while (!page.top.waiting.has("top")) await tick();
    page.top.tree.childFrames = [{ frame: { id: "local", loaderId: "L-local" } }];
    page.top.commit("local");
    page.top.input("local");
    const b = await activity.since(page as unknown as Page, 0);
    page.top.release("top");
    const counts = [
      (await a)?.count ?? 0,
      b?.count ?? 0,
      (await activity.since(page as unknown as Page, 0))?.count ?? 0,
    ];
    expect(counts.reduce((x, y) => x + y)).toBe(1);
    expect(counts[1]).toBe(1);
  });

  it("counts once an input in a new top document that came between the tree and its world", async () => {
    const page = new FakePage(new FakeCdp("top"));
    const activity = new PageActivity();
    await activity.arm(page as unknown as Page);
    // The read gets document A's tree; the top frame then navigates to B, which has an input
    // before its binding.
    page.top.afterTree = () => {
      page.top.tree = { frame: { id: "top", loaderId: "L-B" } };
      page.top.commit("top");
      page.top.input("top");
    };
    expect((await activity.since(page as unknown as Page, 0))?.count).toBe(1);
    expect(await activity.since(page as unknown as Page, 0)).toBeUndefined();
    expect(kept(activity, page)).toEqual({ keys: ["frames", "handed", "top", "total"], sessions: 0 });
  });

  it("takes an answer that comes after the read stopped waiting, for the next read", async () => {
    const page = new FakePage(new FakeCdp("top"));
    const activity = new PageActivity();
    await activity.arm(page as unknown as Page);
    page.top.input("top");
    page.top.held.add("top");
    const started = Date.now();
    expect(await activity.since(page as unknown as Page, 0)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
    page.top.release("top");
    await tick();
    expect((await activity.since(page as unknown as Page, 0))?.count).toBe(1);
  });
});
