import type { Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserDrawnCursor } from "../src/agent-cursor-cdp.js";
import type { OverlayCommand, OverlayReport } from "../src/agent-cursor-overlay.js";
import {
  AgentCursor,
  CURSOR_COLORS,
  CursorInput,
  agentName,
  MAX_GLIDE_MS,
  centerOf,
  cursorLabel,
  glideMs,
  inView,
  ownPage,
  resolveCursor,
} from "../src/agent-cursor.js";
import { extractTuning } from "../src/argv.js";
import { CLIENT_META_KEY, clientFromMeta } from "../src/session.js";
import { readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { resolveTuning } from "../src/tuning.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The agent cursor without a browser: when it is drawn, how long the arrow glides, the labels
 * and colors of several sessions, the commands each step sends to a page, and the identity.json
 * key and flag that turn it on and off. `agent-cursor-chrome.test.ts` runs it on real Chrome.
 */

describe("resolveCursor", () => {
  it("draws it with auto when the browser can be seen: a window, or the live view", () => {
    expect(resolveCursor(undefined, { headless: false, live: false, engine: "chrome" })).toBe(true);
    expect(resolveCursor("auto", { headless: false, live: false, engine: "chrome" })).toBe(true);
    expect(resolveCursor("auto", { headless: true, live: true, engine: "chrome" })).toBe(true);
    expect(resolveCursor("auto", { headless: true, live: false, engine: "chrome" })).toBe(false);
  });

  it("follows on and off, and never draws in read mode, which lays out no page", () => {
    expect(resolveCursor("on", { headless: true, live: false, engine: "chrome" })).toBe(true);
    expect(resolveCursor("off", { headless: false, live: true, engine: "chrome" })).toBe(false);
    expect(resolveCursor("on", { headless: false, live: true, engine: "lightpanda" })).toBe(false);
    expect(resolveCursor("auto", { headless: false, live: false, engine: "camoufox" })).toBe(true);
  });
});

describe("the glide and the geometry", () => {
  it("glides longer for longer distances, never past the cap, and not at all for a step in place", () => {
    const from = { x: 100, y: 100 };
    const near = glideMs(from, { x: 150, y: 100 });
    const far = glideMs(from, { x: 700, y: 500 });
    expect(near).toBeGreaterThan(0);
    expect(far).toBeGreaterThan(near);
    expect(far).toBeLessThanOrEqual(MAX_GLIDE_MS);
    expect(glideMs(from, { x: 100.5, y: 100 })).toBe(0);
    expect(glideMs(undefined, { x: 10, y: 10 })).toBeGreaterThan(0);
    expect(glideMs(from, { x: 900, y: 900 }, 0)).toBe(0);
  });

  it("finds the center of a box and whether some of it is in view", () => {
    expect(centerOf({ x: 10, y: 20, width: 100, height: 40 })).toEqual({ x: 60, y: 40 });
    const view = { width: 800, height: 600 };
    expect(inView({ x: 10, y: 20, width: 100, height: 40 }, view)).toBe(true);
    expect(inView({ x: 10, y: 2000, width: 100, height: 40 }, view)).toBe(false);
    expect(inView({ x: -200, y: 20, width: 100, height: 40 }, view)).toBe(false);
    expect(inView({ x: 790, y: 590, width: 100, height: 40 }, view)).toBe(true);
  });

  it("labels a cursor with the client's name and the identity", () => {
    expect(cursorLabel("Claude Code", "school")).toBe("Claude Code · school");
    expect(cursorLabel("  ", undefined)).toBe("Agent");
  });

  it("names the agents people know by the client name they send, and keeps any other as sent", () => {
    expect(agentName("claude-code")).toBe("Claude Code");
    expect(agentName("claude-code (2)")).toBe("Claude Code (2)");
    expect(agentName("codex-mcp-client")).toBe("Codex");
    expect(agentName("cursor-vscode")).toBe("Cursor");
    expect(agentName("gemini-cli-mcp-client")).toBe("Gemini CLI");
    expect(agentName("Cursor Test Agent")).toBe("Cursor Test Agent");
    expect(agentName("my-agent")).toBe("my-agent");
  });

  it("reads the client name mcpd sends, and nothing that is not a short printable string", () => {
    expect(clientFromMeta({ [CLIENT_META_KEY]: " codex-mcp-client " })).toBe("codex-mcp-client");
    expect(clientFromMeta({ [CLIENT_META_KEY]: "" })).toBeUndefined();
    expect(clientFromMeta({ [CLIENT_META_KEY]: "x".repeat(65) })).toBeUndefined();
    expect(clientFromMeta({ [CLIENT_META_KEY]: "bad\nname" })).toBeUndefined();
    expect(clientFromMeta({ [CLIENT_META_KEY]: 7 })).toBeUndefined();
    expect(clientFromMeta(null)).toBeUndefined();
  });
});

/** A page that records what the cursor sends it, and answers like the overlay. */
function fakePage(report: Partial<OverlayReport> = {}, url = "https://example.test/") {
  const batches: OverlayCommand[][] = [];
  let closed = false;
  const page = {
    isClosed: () => closed,
    url: () => url,
    evaluate: async (_fn: unknown, commands: OverlayCommand[]) => {
      batches.push(commands);
      return {
        reducedMotion: false,
        width: 1200,
        height: 800,
        state: {
          connected: true,
          visible: true,
          busy: false,
          paused: false,
          yours: false,
          stuck: false,
          thinking: false,
          badge: "",
          light: [],
          turning: false,
          lightOnly: false,
          cursors: [],
        },
        ...report,
      };
    },
  };
  return {
    page: page as unknown as Page,
    batches,
    close: () => {
      closed = true;
    },
    ops: () => batches.flat().map((c) => c.op),
  };
}

describe("AgentCursor", () => {
  it("gives each agent session its own color and label, in order, and keeps them", () => {
    const cursor = new AgentCursor({ title: "Claude Code", identity: "school" });
    const a = cursor.actor("s1");
    const b = cursor.actor("s2");
    expect(a).toMatchObject({ name: "Claude Code", label: "Claude Code · school", color: CURSOR_COLORS[0] });
    expect(b).toMatchObject({ name: "Claude Code (2)", label: "Claude Code (2) · school", color: CURSOR_COLORS[1] });
    expect(cursor.actor("s1")).toBe(a);
  });

  it("names a session after its own agent when the call says it, numbering two of the same", () => {
    const cursor = new AgentCursor({ title: "turno-mcpd", identity: "school" });
    expect(cursor.actor("s1", "claude-code").label).toBe("Claude Code · school");
    expect(cursor.actor("s2", "codex-mcp-client")).toMatchObject({ name: "Codex", color: CURSOR_COLORS[1] });
    expect(cursor.actor("s3", "claude-code").label).toBe("Claude Code (2) · school");
  });

  it("lights the edge in the identity's palette, and stays off Chrome's pages and turno's own", async () => {
    const palette = ["#0B7A5E", "#2EA8C9", "#8FD66A"] as const;
    const live = (origin: string) => origin === "http://127.0.0.1:4100";
    const cursor = new AgentCursor({ title: "Claude Code", palette, ownOrigin: live });
    const site = fakePage();
    await cursor.begin(site.page, "s1");
    expect(site.batches[0]).toContainEqual({ op: "light", colors: palette });
    for (const url of [
      "http://127.0.0.1:4100/?code=x",
      "chrome-extension://abc/panel.html",
      "chrome://newtab/",
      "chrome-error://chromewebdata/",
      "view-source:https://example.test/",
    ]) {
      const own = fakePage({}, url);
      await cursor.begin(own.page, "s1");
      expect(own.batches, url).toEqual([]);
    }
    expect(ownPage("http://127.0.0.1:4101/", live)).toBe(false);
    expect(ownPage("about:blank", live)).toBe(false);
    expect(ownPage("not a url")).toBe(false);
    // Without a palette the light takes the agent's color, as the badge does.
    const plain = fakePage();
    await new AgentCursor({ title: "Claude Code" }).begin(plain.page, "s1");
    expect(plain.ops()).not.toContain("light");
  });

  it("tells every page it drew on how many other sessions are at work, wherever they work", async () => {
    const cursor = new AgentCursor({ title: "Claude Code" });
    const a = fakePage();
    const b = fakePage();
    await cursor.begin(a.page, "s1");
    await cursor.begin(b.page, "s2");
    // s2 begins on its own tab: s1's page hears there is one other session at work.
    await new Promise((r) => setTimeout(r, 0));
    expect(a.batches.at(-1)).toContainEqual({ op: "others", n: 1 });
    expect(b.batches.at(-1)).toContainEqual({ op: "others", n: 1 });
    await cursor.end(b.page, "s2");
    await new Promise((r) => setTimeout(r, 0));
    expect(a.batches.at(-1)).toContainEqual({ op: "others", n: 0 });
  });

  it("turns the frame on when a call begins and off when it ends, naming the session each time", async () => {
    const cursor = new AgentCursor({ title: "Codex" });
    const p = fakePage();
    await cursor.begin(p.page, "s1");
    await cursor.end(p.page, "s1");
    const [begin, end] = p.batches;
    expect(begin).toContainEqual({ op: "actor", key: "s1", label: "Codex", name: "Codex", color: CURSOR_COLORS[0] });
    expect(begin).toContainEqual({ op: "busy", key: "s1", on: true });
    expect(end).toContainEqual({ op: "busy", key: "s1", on: false });
    expect(cursor.ownerOf(p.page)).toBe("s1");
  });

  it("waits for the glide, then puts the arrow back where it was on the next document", async () => {
    const waits: number[] = [];
    const cursor = new AgentCursor({ title: "Codex", sleep: async (ms) => void waits.push(ms) });
    const p = fakePage();
    await cursor.begin(p.page, "s1");
    await cursor.glideTo(p.page, { x: 400, y: 300 });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    const move = p.batches.at(-1)!.find((c) => c.op === "move");
    expect(move).toMatchObject({ x: 400, y: 300 });
    expect((move as { ms: number }).ms).toBe(waits[0]);
    // Every later batch starts by placing the arrow there without a glide.
    await cursor.ring(p.page, { x: 1, y: 2, width: 3, height: 4 });
    expect(p.batches.at(-1)).toContainEqual({ op: "move", key: "s1", x: 400, y: 300, ms: 0 });
  });

  it("does not glide when the page asks for reduced motion", async () => {
    const waits: number[] = [];
    const cursor = new AgentCursor({ title: "Codex", sleep: async (ms) => void waits.push(ms) });
    const p = fakePage({ reducedMotion: true });
    await cursor.begin(p.page, "s1");
    await cursor.glideTo(p.page, { x: 400, y: 300 });
    expect(waits).toEqual([]);
  });

  it("hides the overlay while the model's screenshot is taken, and shows it again even when that fails", async () => {
    const cursor = new AgentCursor({ title: "Codex" });
    const p = fakePage();
    await cursor.begin(p.page, "s1");
    const order: string[] = [];
    await cursor.hiddenDuring(p.page, async () => {
      order.push(...p.ops().slice(-1));
    });
    expect(order).toEqual(["visible"]);
    expect(p.batches.at(-1)).toContainEqual({ op: "visible", on: true });
    await expect(
      cursor.hiddenDuring(p.page, async () => {
        throw new Error("no shot");
      }),
    ).rejects.toThrow("no shot");
    expect(p.batches.at(-1)).toContainEqual({ op: "visible", on: true });
  });

  it("leaves a page it never drew on alone when a screenshot is taken there", async () => {
    const cursor = new AgentCursor({ title: "Codex" });
    const p = fakePage();
    expect(await cursor.hiddenDuring(p.page, async () => "shot")).toBe("shot");
    expect(p.batches).toEqual([]);
  });

  it("tells every page about the live view's pause, and never throws on a closed page", async () => {
    const cursor = new AgentCursor({ title: "Codex" });
    const a = fakePage();
    const b = fakePage();
    b.close();
    await cursor.setPaused([a.page, b.page], true);
    expect(a.batches.at(-1)).toContainEqual({ op: "paused", on: true, yours: false });
    expect(b.batches).toEqual([]);
    // A step that needs the person: it is their turn.
    await cursor.setPaused([a.page], true, { kind: "step", page: a.page });
    expect(a.batches.at(-1)).toContainEqual({ op: "paused", on: true, yours: true });
    await cursor.setPaused([a.page], false);
    expect(a.batches.at(-1)).toContainEqual({ op: "paused", on: false, yours: false });
    const broken = { isClosed: () => false, evaluate: async () => Promise.reject(new Error("navigated")) };
    await expect(cursor.begin(broken as unknown as Page, "s1")).resolves.toBeUndefined();
  });
});

/** What Chrome's `Page.getLayoutMetrics` answers for a 1200 by 800 page. */
const METRICS = {
  layoutViewport: { clientWidth: 1200, clientHeight: 800 },
  cssLayoutViewport: { clientWidth: 1200, clientHeight: 800, pageX: 0, pageY: 0 },
  cssVisualViewport: { clientWidth: 1200, clientHeight: 800, zoom: 1 },
};

/** A page with a protocol session that counts its calls; the methods in `hang` never answer. */
function fakeChromePage(hang: readonly string[] = [], url = "https://example.test/") {
  const calls: string[] = [];
  const batches: OverlayCommand[][] = [];
  let sessions = 0;
  const cdp = {
    send: (method: string) => {
      calls.push(method);
      if (hang.includes(method)) return new Promise<never>(() => {});
      return Promise.resolve(method === "Page.getLayoutMetrics" ? METRICS : {});
    },
  };
  const page = {
    isClosed: () => false,
    url: () => url,
    // The overlay in the page, for the edge light of `light`.
    evaluate: async (_fn: unknown, commands: OverlayCommand[]) => {
      batches.push(commands);
      return { reducedMotion: false, width: 1200, height: 800, state: {} };
    },
    context: () => ({
      newCDPSession: async () => {
        sessions++;
        return cdp;
      },
    }),
  };
  return { page: page as unknown as Page, calls, batches, sessions: () => sessions };
}

/** A locator that counts how often it is measured and clicked. */
function fakeLocator() {
  const seen = { boxes: 0, clicks: 0 };
  const locator = {
    boundingBox: async () => {
      seen.boxes++;
      return { x: 100, y: 100, width: 120, height: 40 };
    },
    click: async () => {
      seen.clicks++;
    },
  };
  return { locator: locator as unknown as Parameters<CursorInput["wrapLocator"]>[0], seen };
}

/** Rejects when `work` is still going after `ms`: a step that waits for a drawing never ends. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("the light of presence balanced", () => {
  it("puts the edge light alone in the page while Chrome draws the marks, and hides it for the shot", async () => {
    const cursor = new BrowserDrawnCursor({ title: "Codex", light: true, palette: ["#0B7A5E", "#2EA8C9", "#8FD66A"] });
    const p = fakeChromePage();
    const { locator } = fakeLocator();
    const click = new CursorInput(cursor, false).wrapLocator(locator, p.page);
    await cursor.begin(p.page, "s1");
    await click.click();
    await cursor.hiddenDuring(p.page, async () => "shot");
    await cursor.end(p.page, "s1");
    await vi.waitFor(() => expect(p.calls).toContain("Overlay.highlightRect"));
    const ops = p.batches.flat();
    // Every batch is the light alone: no ring, ripple or move goes to the page.
    for (const b of p.batches) expect(b).toContainEqual({ op: "only", on: true });
    expect(ops).toContainEqual({ op: "light", colors: ["#0B7A5E", "#2EA8C9", "#8FD66A"] });
    expect(ops.map((c) => c.op)).toEqual(expect.arrayContaining(["busy", "visible"]));
    expect(ops.some((c) => c.op === "ring" || c.op === "ripple")).toBe(false);
  });

  it("draws nothing in the page without light, and nothing at all on a page of its own", async () => {
    const plain = fakeChromePage();
    await new BrowserDrawnCursor({ title: "Codex" }).begin(plain.page, "s1");
    expect(plain.batches).toEqual([]);
    // A click, the model's screenshot and a pause on the browser's own page open no session either.
    const own = fakeChromePage([], "chrome-extension://abc/panel.html");
    const cursor = new BrowserDrawnCursor({ title: "Codex", light: true });
    const { locator, seen } = fakeLocator();
    await cursor.begin(own.page, "s1");
    await new CursorInput(cursor, false).wrapLocator(locator, own.page).click();
    expect(await cursor.hiddenDuring(own.page, async () => "shot")).toBe("shot");
    await cursor.setPaused([own.page], true, {
      kind: "step",
      page: own.page,
      box: { x: 1, y: 1, width: 10, height: 10 },
    });
    await cursor.end(own.page, "s1");
    expect(seen.clicks).toBe(1);
    expect(own.batches).toEqual([]);
    expect(own.sessions()).toBe(0);
  });

  it("puts a pause's light only in a page that has the light already, or the step's own page", async () => {
    const cursor = new BrowserDrawnCursor({ title: "Codex", light: true });
    const worked = fakeChromePage();
    const idle = fakeChromePage();
    await cursor.begin(worked.page, "s1");
    await cursor.end(worked.page, "s1");
    const before = worked.batches.length;
    await cursor.setPaused([worked.page, idle.page], true);
    expect(worked.batches.slice(before).flat()).toContainEqual({ op: "only", on: true });
    expect(worked.batches.slice(before).flat()).toContainEqual({ op: "paused", on: true, yours: false });
    expect(idle.batches).toEqual([]);
    await cursor.setPaused([worked.page, idle.page], false);
    // A step that needs the person reaches its own page, even one the agent never worked in.
    await cursor.setPaused([worked.page, idle.page], true, { kind: "step", page: idle.page });
    expect(idle.batches.flat()).toContainEqual({ op: "paused", on: true, yours: true });
  });

  it("hides the layer for the shot of a session no one watches, but not on a page a dialog holds", async () => {
    let watched = true;
    let blocked = false;
    const cursor = new BrowserDrawnCursor({
      title: "Codex",
      light: true,
      watched: () => watched,
      blocked: () => blocked,
    });
    const p = fakeChromePage();
    await cursor.begin(p.page, "s1");
    await cursor.end(p.page, "s1");
    watched = false;
    await cursor.begin(p.page, "s1");
    // A dialog holds the page: the shot runs, and nothing waits on its renderer.
    blocked = true;
    let at = p.batches.length;
    expect(await cursor.hiddenDuring(p.page, async () => "shot")).toBe("shot");
    expect(p.batches.length).toBe(at);
    // Without the dialog the layer is hidden for the shot and shown after, and nothing else is sent.
    blocked = false;
    at = p.batches.length;
    expect(await cursor.hiddenDuring(p.page, async () => "shot")).toBe("shot");
    expect(p.batches.slice(at)).toEqual([false, true]);
  });

  it("says on every page of a stuck session that it looks stuck, and clears them all", async () => {
    const cursor = new BrowserDrawnCursor({ title: "Codex", light: true });
    const p = fakeChromePage();
    const q = fakeChromePage();
    const other = fakeChromePage();
    for (const [page, key] of [
      [p, "s1"],
      [q, "s1"],
      [other, "s2"],
    ] as const) {
      await cursor.begin(page.page, key);
      await cursor.end(page.page, key);
    }
    const since = (): [number, number, number] => [p.batches.length, q.batches.length, other.batches.length];
    const sent = (x: typeof p, from: number) => x.batches.slice(from).flat();
    let at = since();
    await cursor.setStuck("s1");
    expect(sent(p, at[0])).toContainEqual({ op: "stuck", on: true });
    expect(sent(q, at[1])).toContainEqual({ op: "stuck", on: true });
    expect(other.batches.length).toBe(at[2]);
    // Unchanged, nothing is sent.
    at = since();
    await cursor.setStuck("s1");
    expect(since()).toEqual(at);
    // Another session is stuck now: the first one's pages clear, the second one's turn red.
    await cursor.setStuck("s2");
    expect(sent(p, at[0])).toContainEqual({ op: "stuck", on: false });
    expect(sent(q, at[1])).toContainEqual({ op: "stuck", on: false });
    expect(sent(other, at[2])).toContainEqual({ op: "stuck", on: true });
    // A batch of the first session on its page says it is not the stuck one.
    at = since();
    await cursor.begin(p.page, "s1");
    expect(sent(p, at[0])).toContainEqual({ op: "stuck", on: false });
    await cursor.end(p.page, "s1");
    at = since();
    await cursor.setStuck(undefined);
    expect(sent(other, at[2])).toContainEqual({ op: "stuck", on: false });
  });
});

describe("the still light of presence fast", () => {
  it("adds nothing while the agent works, and a still light only where a person is needed", async () => {
    const cursor = new AgentCursor({ title: "Codex", personOnly: true, maxGlideMs: 0 });
    const worked = fakeChromePage();
    const other = fakeChromePage();
    const { locator, seen } = fakeLocator();
    await cursor.begin(worked.page, "s1");
    await new CursorInput(cursor, false).wrapLocator(locator, worked.page).click();
    await cursor.end(worked.page, "s1");
    // The click ran as it is: nothing measured, nothing sent to the page.
    expect(seen).toEqual({ boxes: 0, clicks: 1 });
    expect(worked.batches).toEqual([]);
    // The person's controls: the page the last call worked on, and no other.
    await cursor.setPaused([worked.page, other.page], true);
    expect(worked.batches.flat()).toContainEqual({ op: "only", on: true, still: true });
    expect(worked.batches.flat()).toContainEqual({ op: "paused", on: true, yours: false });
    expect(other.batches).toEqual([]);
    await cursor.setPaused([worked.page, other.page], false);
    // The person state ended: the layer is taken out (one call with no commands) and forgotten, so
    // calls on another tab reach that page no more.
    expect(worked.batches.at(-1)).toBeUndefined();
    const lit = worked.batches.length;
    await cursor.begin(other.page, "s1");
    await cursor.end(other.page, "s1");
    await cursor.begin(worked.page, "s1");
    await cursor.end(worked.page, "s1");
    expect(worked.batches.length).toBe(lit);
    // A step that needs the person: its own page.
    await cursor.setPaused([worked.page, other.page], true, { kind: "step", page: other.page });
    expect(other.batches.flat()).toContainEqual({ op: "paused", on: true, yours: true });
    await cursor.setPaused([worked.page, other.page], false);
    // A session that looks stuck: its last page.
    const fresh = fakeChromePage();
    await cursor.begin(fresh.page, "s2");
    await cursor.end(fresh.page, "s2");
    expect(fresh.batches).toEqual([]);
    await cursor.setStuck("s2");
    expect(fresh.batches.flat()).toContainEqual({ op: "stuck", on: true });
  });
});

describe("the still light of presence fast, taken down", () => {
  it("takes the light out once a dialog is answered, and never puts it back", async () => {
    let dialog = false;
    const cursor = new AgentCursor({ title: "Codex", personOnly: true, maxGlideMs: 0, blocked: () => dialog });
    const lit = fakeChromePage();
    const other = fakeChromePage();
    await cursor.begin(lit.page, "s1");
    await cursor.end(lit.page, "s1");
    await cursor.setPaused([lit.page, other.page], true);
    const shown = lit.batches.length;
    // The person opened a confirm and handed back: no script runs in that page now.
    dialog = true;
    await cursor.setPaused([lit.page, other.page], false);
    expect(lit.batches.length).toBe(shown);
    dialog = false;
    for (let i = 0; i < 3; i++) {
      await cursor.begin(other.page, "s1");
      await cursor.end(other.page, "s1");
    }
    // One take-down (a call with no commands), then nothing.
    expect(lit.batches.slice(shown)).toEqual([undefined]);
  });

  it("sends nothing to a page whose light is being taken out", async () => {
    const cursor = new AgentCursor({ title: "Codex", personOnly: true, maxGlideMs: 0 });
    const lit = fakeChromePage();
    await cursor.begin(lit.page, "s1");
    await cursor.end(lit.page, "s1");
    await cursor.setPaused([lit.page], true);
    const shown = lit.batches.length;
    // A call begins while the take-down is still on its way.
    const resumed = cursor.setPaused([lit.page], false);
    await cursor.begin(lit.page, "s1");
    await cursor.end(lit.page, "s1");
    await resumed;
    expect(lit.batches.slice(shown)).toEqual([undefined]);
  });

  it("moves the stuck light to the page the stuck session works on next", async () => {
    const cursor = new AgentCursor({ title: "Codex", personOnly: true, maxGlideMs: 0 });
    const first = fakeChromePage();
    const next = fakeChromePage();
    await cursor.begin(first.page, "s1");
    await cursor.end(first.page, "s1");
    await cursor.setStuck("s1");
    expect(first.batches.flat()).toContainEqual({ op: "stuck", on: true });
    await cursor.begin(next.page, "s1");
    await cursor.end(next.page, "s1");
    expect(next.batches.flat()).toContainEqual({ op: "stuck", on: true });
    expect(first.batches.at(-1)).toBeUndefined();
    await cursor.setStuck(undefined);
    expect(next.batches.at(-1)).toBeUndefined();
  });
});

describe("the cursor when no one watches", () => {
  it("draws nothing headless while no one watches, and starts drawing on the next call after a viewer connects", async () => {
    let watched = false;
    const cursor = new BrowserDrawnCursor({ title: "Codex", watched: () => watched });
    const p = fakeChromePage();
    const { locator, seen } = fakeLocator();
    const click = new CursorInput(cursor, false).wrapLocator(locator, p.page);

    await cursor.begin(p.page, "s1");
    await click.click();
    expect(await cursor.hiddenDuring(p.page, async () => "shot")).toBe("shot");
    await cursor.end(p.page, "s1");
    // The action ran as it is: nothing measured, no protocol session, no drawing call.
    expect(seen).toEqual({ boxes: 0, clicks: 1 });
    expect(p.sessions()).toBe(0);
    expect(p.calls).toEqual([]);

    // A viewer connects: the next call draws, the one after that too.
    watched = true;
    await cursor.begin(p.page, "s1");
    await click.click();
    await cursor.end(p.page, "s1");
    await vi.waitFor(() => expect(p.calls).toContain("Overlay.highlightRect"));
    expect(seen).toEqual({ boxes: 1, clicks: 2 });
    expect(p.sessions()).toBe(1);

    // The viewer leaves: a call that begins now draws nothing again.
    watched = false;
    const before = p.calls.length;
    await cursor.begin(p.page, "s1");
    await click.click();
    await cursor.end(p.page, "s1");
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.boxes).toBe(1);
    expect(p.calls).toHaveLength(before);
  });

  it("still hides a box drawn earlier from the model's screenshot, when the call that takes it began unwatched", async () => {
    let watched = true;
    const cursor = new BrowserDrawnCursor({ title: "Codex", watched: () => watched });
    const p = fakeChromePage();
    // The red box's moment is held still, so a slow machine cannot end it before the shot.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // A call that fails leaves Chrome's red box on its target for a moment; then the viewer leaves.
      await cursor.begin(p.page, "s1");
      await cursor.ring(p.page, { x: 100, y: 100, width: 120, height: 40 }, "click");
      await cursor.end(p.page, "s1", true);
      await vi.waitFor(() => expect(p.calls.filter((c) => c === "Overlay.highlightRect")).toHaveLength(2));
      watched = false;
      await cursor.begin(p.page, "s1");
      const seen: string[] = [];
      const before = p.calls.length;
      await cursor.hiddenDuring(p.page, async () => {
        seen.push(...p.calls.slice(before));
      });
      // Hidden while the shot is taken, and put back after it, with no session opened for the shot.
      expect(seen).toEqual(["Overlay.hideHighlight"]);
      expect(p.calls.at(-1)).toBe("Overlay.highlightRect");
      expect(p.sessions()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws the page's overlay for no one either, and decides again at each call", async () => {
    let watched = false;
    const cursor = new AgentCursor({ title: "Codex", watched: () => watched });
    const p = fakePage();
    await cursor.begin(p.page, "s1");
    await cursor.end(p.page, "s1");
    expect(p.batches).toEqual([]);
    watched = true;
    await cursor.begin(p.page, "s1");
    await cursor.end(p.page, "s1");
    expect(p.ops()).toContain("busy");
  });

  it.each([
    [
      "the cursor Chrome draws",
      () => {
        const p = fakeChromePage(["Page.setInputVisualization", "Overlay.highlightRect", "Overlay.hideHighlight"]);
        return { page: p.page, cursor: new BrowserDrawnCursor({ title: "Codex" }), drawn: () => p.calls };
      },
      "Overlay.highlightRect",
    ],
    [
      "the overlay in the page",
      () => {
        const batches: OverlayCommand[][] = [];
        const report = { reducedMotion: false, width: 1200, height: 800, state: {} };
        const page = {
          isClosed: () => false,
          url: () => "https://example.test/",
          evaluate: (_fn: unknown, commands: OverlayCommand[]) => {
            batches.push(commands);
            const visual = commands.some((c) => c.op === "ring" || c.op === "ripple");
            return visual ? new Promise<never>(() => {}) : Promise.resolve(report);
          },
        };
        return {
          page: page as unknown as Page,
          cursor: new AgentCursor({ title: "Codex" }),
          drawn: () => batches.flat().map((c) => c.op),
        };
      },
      "ring",
    ],
  ])("never waits for the ring or the ripple of %s", async (_, make, ring) => {
    const { page, cursor, drawn } = make();
    const { locator, seen } = fakeLocator();
    const click = new CursorInput(cursor, false).wrapLocator(locator, page);
    // The ring and the ripple never get an answer, and the call goes on to the action all the same.
    await within(
      1_000,
      (async () => {
        await cursor.begin(page, "s1");
        await click.click();
      })(),
    );
    expect(seen.clicks).toBe(1);
    // They were asked for, not skipped.
    await vi.waitFor(() => expect(drawn()).toContain(ring));
  });
});

describe("the cursor setting", () => {
  let sb: Sandbox;
  beforeEach(() => {
    sb = sandbox();
  });
  afterEach(() => sb.cleanup());

  it("writes identity.json cursor as format 12, checks its value and drops back when removed", () => {
    const on = writeIdentitySettings("school", { cursor: "off" }, sb.env);
    expect(on.version).toBe(12);
    expect(readIdentitySettings("school", sb.env)?.cursor).toBe("off");
    expect(() => writeIdentitySettings("school", { cursor: "maybe" as "on" }, sb.env)).toThrow(
      'cursor must be "auto" (the default, while a window is shown or someone has the live view or panel open), "on" or "off"',
    );
    expect(writeIdentitySettings("school", { cursor: null }, sb.env).version).toBe(1);
  });

  it("keeps camoufox at format 11 and goes to 12 with the cursor", () => {
    expect(writeIdentitySettings("fox", { engine: "camoufox" }, sb.env).version).toBe(11);
    expect(writeIdentitySettings("fox", { cursor: "on" }, sb.env).version).toBe(12);
  });

  it("is auto by default; --cursor wins over identity.json", () => {
    const base = { created: "2026-11-20T00:00:00.000Z", updated: "2026-11-20T00:00:00.000Z" };
    expect(resolveTuning(undefined).cursor).toBe("auto");
    expect(resolveTuning({ ...base, version: 12, cursor: "off" }).cursor).toBe("off");
    expect(resolveTuning({ ...base, version: 12, cursor: "off" }, { cursor: "on" }).cursor).toBe("on");
    expect(extractTuning(["--cursor", "on", "--identity", "x"])).toEqual({
      tuning: { cursor: "on" },
      rest: ["--identity", "x"],
    });
    expect(() => extractTuning(["--cursor=sometimes"])).toThrow('--cursor must be "auto"');
  });
});
