import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { expect, it, vi } from "vitest";
import { StorageWrites, WATCH_MS } from "../src/storage-writes.js";

function pendingPage() {
  let resolve: () => void;
  const registration = new Promise<void>((done) => {
    resolve = done;
  });
  const session = Object.assign(new EventEmitter(), { send: () => registration, detach: async () => {} });
  const page = {
    mainFrame() {},
    url: () => "http://127.0.0.1/",
    context: () => ({ newCDPSession: async () => session }),
  } as unknown as Page;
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
  } finally {
    slow.resolve();
    never.resolve();
    writes.stop();
    vi.useRealTimers();
  }
});
