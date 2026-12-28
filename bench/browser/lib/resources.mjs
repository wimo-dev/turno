import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(path) {
  if (process.platform !== "linux") return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM", "ENOTDIR"].includes(error.code)) return undefined;
    throw error;
  }
}

// The group includes any other processes sharing it. memory.peak can predate
// the task, so record memory.current at both ends of the measured interval.
export function cgroupMeter(load = read) {
  const group = /^0::(\/.*)$/m.exec(load("/proc/self/cgroup") ?? "")?.[1];
  const file = (name) =>
    group && !group.split("/").includes("..") ? load(join("/sys/fs/cgroup", group, name)) : undefined;
  const cpu = () => Number(/^usage_usec (\d+)$/m.exec(file("cpu.stat") ?? "")?.[1]);
  const memory = () => {
    const value = file("memory.current")?.trim();
    return value && /^\d+$/.test(value) ? Number(value) : null;
  };
  const memoryStartBytes = memory();
  const start = cpu();
  return () => {
    const delta = cpu() - start;
    return { cpuUsec: delta >= 0 ? delta : null, memoryStartBytes, memoryEndBytes: memory() };
  };
}
