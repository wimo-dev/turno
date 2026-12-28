import assert from "node:assert/strict";
import test from "node:test";
import { cgroupMeter } from "./lib/resources.mjs";

test("measures task CPU and memory in the current unified group", () => {
  const files = new Map([
    ["/proc/self/cgroup", "1:cpu:/old\n0::/group\n"],
    ["/sys/fs/cgroup/group/cpu.stat", "usage_usec 100\nuser_usec 50"],
    ["/sys/fs/cgroup/group/memory.current", "1024\n"],
  ]);
  const meter = cgroupMeter((path) => files.get(path));
  files.set("/sys/fs/cgroup/group/cpu.stat", "usage_usec 350");
  files.set("/sys/fs/cgroup/group/memory.current", "512");
  assert.deepEqual(meter(), { cpuUsec: 250, memoryStartBytes: 1024, memoryEndBytes: 512 });
});

test("missing counters stay null", () => {
  const missing = { cpuUsec: null, memoryStartBytes: null, memoryEndBytes: null };
  assert.deepEqual(cgroupMeter(() => undefined)(), missing);
  assert.deepEqual(cgroupMeter((path) => (path === "/proc/self/cgroup" ? "0::/" : ""))(), missing);
});
