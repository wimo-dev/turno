import type { Page } from "patchright-core";
import { describe, expect, it, vi } from "vitest";
import type { OverlayCommand } from "../src/agent-cursor-overlay.js";
import { AgentCursor, doingOf } from "../src/agent-cursor.js";

/**
 * What the notch is told without a browser: what each call does, and a sign-in from the vault
 * that holds every step it takes. `agent-cursor-notch-chrome.test.ts` shows it on real Chrome.
 */

/** A page that records the busy commands the cursor sends it. */
function fakePage() {
  const busy: Extract<OverlayCommand, { op: "busy" }>[] = [];
  const page = {
    isClosed: () => false,
    url: () => "https://example.test/",
    evaluate: async (_fn: unknown, commands: OverlayCommand[]) => {
      for (const c of commands) if (c.op === "busy") busy.push(c);
      return { reducedMotion: false, width: 800, height: 600, state: {} };
    },
  };
  return { page: page as unknown as Page, busy };
}

describe("what the notch says a call does", () => {
  it("opens the host, reads, clicks and types into what the agent named, and signs in from the vault", () => {
    expect(doingOf("browser_navigate", "navigate", "https://www.example.org/a/b")).toEqual({
      kind: "open",
      object: "example.org",
    });
    // Back and forward name no host (the page they reach is not known before it loads); a reload, the page's own.
    expect(doingOf("browser_navigate_back", "navigate", "", "https://news.example.com/x")).toEqual({
      kind: "back",
      object: "",
    });
    expect(doingOf("browser_navigate_forward", "navigate", "")).toEqual({ kind: "forward", object: "" });
    expect(doingOf("browser_reload", "navigate", "", "https://user:pw@news.example.com:8443/x")).toEqual({
      kind: "open",
      object: "news.example.com",
    });
    expect(doingOf("browser_reload", "navigate", "", "http://[::1]:4100/")).toEqual({ kind: "open", object: "[::1]" });
    expect(doingOf("browser_snapshot", "read", "")).toEqual({ kind: "read", object: "" });
    expect(doingOf("browser_click", "click", "Search button")).toEqual({ kind: "click", object: "Search button" });
    expect(doingOf("browser_type", "type", "Search field")).toEqual({ kind: "type", object: "Search field" });
    // A key names no field.
    expect(doingOf("browser_press_key", "type", "Enter")).toEqual({ kind: "type", object: "" });
    expect(doingOf("browser_login", "type", "example.org")).toEqual({ kind: "login", object: "" });
    expect(doingOf("browser_tabs", "tabs", "list")).toBeUndefined();
  });

  it("says signing in on every step of a sign-in, and lets the light go only when the sign-in ends", async () => {
    const cursor = new AgentCursor({ title: "claude-code", notch: true });
    const { page, busy } = fakePage();
    cursor.signIn(page, "s1", true);
    // A step of the sign-in types into the password field: the notch still says signing in.
    await cursor.begin(page, "s1", undefined, false, { kind: "type", object: "Password" });
    await cursor.end(page, "s1");
    expect(busy).toEqual([
      { op: "busy", key: "s1", on: true, doing: { kind: "login", object: "" } },
      { op: "busy", key: "s1", on: true, doing: { kind: "login", object: "" } },
    ]);
    cursor.signIn(page, "s1", false);
    await cursor.begin(page, "s1", undefined, false, { kind: "type", object: "Search" });
    expect(busy.slice(2)).toEqual([
      { op: "busy", key: "s1", on: false },
      { op: "busy", key: "s1", on: true, doing: { kind: "type", object: "Search" } },
    ]);
  });

  it("lets a sign-in go on without waiting for the page to draw it", async () => {
    const cursor = new AgentCursor({ title: "claude-code", notch: true });
    const sent: OverlayCommand[] = [];
    let drawn = 0;
    // The renderer holds every drawing for a second.
    const page = {
      isClosed: () => false,
      url: () => "https://example.test/",
      evaluate: async (_fn: unknown, commands: OverlayCommand[]) => {
        sent.push(...commands);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        drawn++;
        return { reducedMotion: false, width: 800, height: 600, state: {} };
      },
    } as unknown as Page;
    const started = performance.now();
    expect(cursor.signIn(page, "s1", true)).toBeUndefined();
    cursor.signIn(page, "s1", false);
    expect(performance.now() - started).toBeLessThan(100);
    // Both drawings were asked for and neither has finished: the sign-in did not wait for them.
    expect(sent.filter((c) => c.op === "busy")).toEqual([
      { op: "busy", key: "s1", on: true, doing: { kind: "login", object: "" } },
      { op: "busy", key: "s1", on: false },
    ]);
    expect(drawn).toBe(0);
    await vi.waitFor(() => expect(drawn).toBe(2), { timeout: 3_000 });
  });

  it("says a passkey sign-in, lets a sign-in that never settles go after its bound, and forgets an ended session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const cursor = new AgentCursor({ title: "claude-code", notch: true });
      const { page, busy } = fakePage();
      cursor.signIn(page, "s1", true, undefined, true);
      expect(busy.at(-1)).toEqual({ op: "busy", key: "s1", on: true, doing: { kind: "login", object: "passkey" } });
      // The login hangs: three minutes on, a step of the session says what it does again.
      vi.advanceTimersByTime(181_000);
      await cursor.begin(page, "s1", undefined, false, { kind: "click", object: "Next" });
      expect(busy.at(-1)).toEqual({ op: "busy", key: "s1", on: true, doing: { kind: "click", object: "Next" } });
      cursor.signIn(page, "s2", true);
      cursor.forget("s2");
      await cursor.end(page, "s2");
      expect(busy.at(-1)).toEqual({ op: "busy", key: "s2", on: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts the calls of a run and its seconds, starting over after 20 s with none, and the steps of a flow being recorded", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sent: OverlayCommand[] = [];
      const page = {
        isClosed: () => false,
        url: () => "https://example.test/",
        evaluate: async (_fn: unknown, commands: OverlayCommand[]) => {
          sent.push(...commands);
          return { reducedMotion: false, width: 800, height: 600, state: {} };
        },
      } as unknown as Page;
      const last = (op: OverlayCommand["op"]) => sent.filter((c) => c.op === op).at(-1);
      const cursor = new AgentCursor({ title: "claude-code", notch: true });
      await cursor.begin(page, "s1");
      vi.advanceTimersByTime(3_000);
      await cursor.end(page, "s1");
      await cursor.begin(page, "s1");
      vi.advanceTimersByTime(2_000);
      await cursor.end(page, "s1");
      await cursor.setRecording("s1", 2);
      expect(last("run")).toEqual({ op: "run", steps: 2, ms: 5_000 });
      expect(last("rec")).toEqual({ op: "rec", steps: 2 });
      vi.advanceTimersByTime(21_000);
      await cursor.begin(page, "s1");
      await cursor.end(page, "s1");
      await cursor.setRecording("s1", undefined);
      expect(last("run")).toEqual({ op: "run", steps: 1, ms: 0 });
      expect(last("rec")).toEqual({ op: "rec" });
      // The session ends: its run and its flow go with it.
      await cursor.setRecording("s1", 4);
      cursor.forget("s1");
      const before = sent.length;
      await cursor.begin(page, "s1");
      expect(sent.slice(before)).toContainEqual({ op: "rec" });
      expect(sent.slice(before).some((c) => c.op === "run")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
