import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { expect, it, vi } from "vitest";
import { DIALOG_GRACE_MS } from "../src/call-watchdog.js";
import { DIALOG_WATCH_MS, StorageWrites, WATCH_MS } from "../src/storage-writes.js";

function pendingPage() {
  let resolve: () => void;
  const registration = new Promise<void>((done) => {
    resolve = done;
  });
  const session = Object.assign(new EventEmitter(), { send: () => registration, detach: async () => {} });
  const page = Object.assign(new EventEmitter(), {
    mainFrame() {},
    url: () => "http://127.0.0.1/",
    context: () => ({ newCDPSession: async () => session }),
  }) as unknown as Page & EventEmitter;
  return { page, resolve: () => resolve() };
}

it("waits for a storage watch added while registrations are pending", async () => {
  const writes = new StorageWrites();
  const first = pendingPage();
  const second = pendingPage();
  let started = false;
  writes.watch(first.page);
  const ready = writes.ready().then(() => {
    started = true;
  });
  writes.watch(second.page);
  first.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const startedBeforeSecond = started;
  second.resolve();
  await ready;
  writes.stop();
  expect(startedBeforeSecond).toBe(false);
  expect(writes.unwatched.has(second.page)).toBe(false);
});

it("marks a pending watch at the original registration deadline", async () => {
  vi.useFakeTimers();
  const writes = new StorageWrites();
  const first = pendingPage();
  const second = pendingPage();
  try {
    writes.watch(first.page);
    const ready = vi.fn();
    const wait = writes.ready().then(ready);
    await vi.advanceTimersByTimeAsync(WATCH_MS - 10);
    writes.watch(second.page);
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(ready).toHaveBeenCalledOnce();
    await wait;
    expect(writes.unwatched.has(second.page)).toBe(true);
  } finally {
    first.resolve();
    second.resolve();
    writes.stop();
    vi.useRealTimers();
  }
});

it("gives a page open before the script up to WATCH_MS to answer its watch", async () => {
  vi.useFakeTimers();
  const writes = new StorageWrites();
  const slow = pendingPage();
  const never = pendingPage();
  try {
    writes.watch(slow.page);
    writes.watch(never.page);
    const wait = writes.ready();
    await vi.advanceTimersByTimeAsync(1_000);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(WATCH_MS - 1_000);
    await wait;
    expect([writes.unwatched.has(slow.page), writes.unwatched.has(never.page)]).toEqual([false, true]);
    expect([slow.page.listenerCount("dialog"), never.page.listenerCount("dialog")]).toEqual([0, 0]);
  } finally {
    slow.resolve();
    never.resolve();
    writes.stop();
    vi.useRealTimers();
  }
});

it("gives a page that shows a dialog, or opens one, DIALOG_WATCH_MS for its watch", async () => {
  vi.useFakeTimers();
  const showing = pendingPage();
  const opens = pendingPage();
  const answers = pendingPage();
  const writes = new StorageWrites((p) => p === showing.page || p === answers.page);
  try {
    for (const p of [showing, opens, answers]) writes.watch(p.page);
    const ready = vi.fn();
    const wait = writes.ready().then(ready);
    opens.page.emit("dialog", {});
    await vi.advanceTimersByTimeAsync(DIALOG_WATCH_MS / 2);
    // Its dialog is a frame's of another site: the page itself answers.
    answers.resolve();
    await vi.advanceTimersByTimeAsync(DIALOG_WATCH_MS / 2);
    await wait;
    expect(ready).toHaveBeenCalledOnce();
    const unwatched = [showing, opens, answers].map((p) => writes.unwatched.has(p.page));
    expect(unwatched).toEqual([true, true, false]);
    expect([showing, opens, answers].map((p) => p.page.listenerCount("dialog"))).toEqual([0, 0, 0]);
  } finally {
    for (const p of [showing, opens, answers]) p.resolve();
    writes.stop();
    vi.useRealTimers();
  }
});

it("keeps the wait for a page with a dialog well under the call's dialog grace", () => {
  // Past the grace, the watchdog answers the call with the dialog before the script starts; the
  // margin leaves the rest of the checks before the script their time.
  expect(DIALOG_WATCH_MS + 500).toBeLessThan(DIALOG_GRACE_MS);
  expect(DIALOG_WATCH_MS).toBeLessThan(WATCH_MS);
});
