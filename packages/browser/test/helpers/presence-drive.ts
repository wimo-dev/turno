import type { Page } from "patchright-core";
import type { AgentCursor } from "../../src/agent-cursor.js";

/**
 * A page as the agent cursor sees it: what reaches it as a batch (each `evaluate`), and each
 * protocol call of its session. `refuse`: Chrome refuses the protocol session, so the Chrome-drawn
 * cursor draws in the page instead (its fallback).
 */
export function recordingPage(refuse = false) {
  const scripts: unknown[] = [];
  const calls: string[] = [];
  const metrics = {
    layoutViewport: { clientWidth: 1200, clientHeight: 800 },
    cssLayoutViewport: { clientWidth: 1200, clientHeight: 800, pageX: 0, pageY: 0 },
    cssVisualViewport: { clientWidth: 1200, clientHeight: 800, zoom: 1 },
  };
  const cdp = {
    send: async (method: string) => {
      calls.push(method);
      return method === "Page.getLayoutMetrics" ? metrics : {};
    },
  };
  const page = {
    isClosed: () => false,
    url: () => "https://example.test/",
    evaluate: async (_fn: unknown, commands: unknown) => {
      scripts.push(commands);
      return { reducedMotion: false, width: 1200, height: 800, state: { doc: 1 } };
    },
    context: () => ({
      newCDPSession: async () => {
        if (refuse) throw new Error("Protocol error: not supported");
        return cdp;
      },
    }),
  };
  return { page: page as unknown as Page, scripts, calls };
}

/** The calls of the notch, which a cursor of an older build does not have: each is skipped there. */
type NotchCalls = {
  signIn?(page: Page, key: string, on: boolean, client?: string, passkey?: boolean): Promise<void>;
  setRecording?(key: string, steps: number | undefined): Promise<void>;
  forget?(key: string): void;
};

/**
 * One session's calls on one page, as the host drives the cursor, with every fact the notch can
 * be told: what the call does, a sign-in from the vault, a flow being recorded, a person step with
 * its words and the hand-back rule, a pause with its countdown, and why the session looks stuck.
 * `facts: false` drives it as a host with no notch does: the same calls, none of those facts.
 */
export async function driveSession(cursor: AgentCursor, page: Page, facts = true) {
  const notch = cursor as AgentCursor & NotchCalls;
  const box = { x: 100, y: 100, width: 120, height: 40 };
  const center = { x: 160, y: 120 };
  const doing = facts ? { kind: "click" as const, object: "Sign in" } : undefined;
  // The arguments a host with no notch never passes go in only with `facts`.
  const begin = cursor.begin.bind(cursor) as (...a: unknown[]) => Promise<void>;
  const paused = cursor.setPaused.bind(cursor) as (...a: unknown[]) => Promise<void>;
  const stuck = cursor.setStuck.bind(cursor) as (...a: unknown[]) => Promise<void>;
  await begin(page, "s1", "claude-code", false, ...(doing ? [doing] : []));
  const stroke = cursor.strokeFor(page, cursor.glideFor(page, center));
  await cursor.ring(page, box, "click");
  await cursor.glideTo(page, center);
  await cursor.hiddenDuring(page, async () => {});
  await cursor.end(page, "s1");
  if (facts) {
    await notch.signIn?.(page, "s1", true, "claude-code", true);
    await notch.signIn?.(page, "s1", false);
    await notch.setRecording?.("s1", 2);
  }
  const cue = { kind: "step" as const, page, text: "Read the heading." };
  await paused([page], true, cue, ...(facts ? [{ text: "Read the heading.", idleMs: 5000 }] : []));
  await paused([page], false);
  await paused([page], true, undefined, ...(facts ? [{ idleMs: 5000 }] : []));
  await paused([page], false);
  await stuck("s1", ...(facts ? [{ target: "Gone", count: 3 }] : []));
  await stuck(undefined);
  if (facts) {
    await notch.setRecording?.("s1", undefined);
    notch.forget?.("s1");
  }
  return stroke;
}
