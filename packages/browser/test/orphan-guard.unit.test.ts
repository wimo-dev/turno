import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { limitServerCoreDumps } from "../src/driver-patches/orphan-guard.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

it.skipIf(process.platform !== "linux")("warns once and continues when prlimit is missing", () => {
  vi.mocked(spawnSync).mockReturnValue({
    pid: 0,
    output: [],
    stdout: "",
    stderr: "",
    status: null,
    signal: null,
    error: Object.assign(new Error("unavailable"), { code: "ENOENT" }),
  });
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    limitServerCoreDumps({ TURNO_BROWSER_ORPHAN_GUARD: "on" });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "--orphan-guard: prlimit failed (ENOENT). The server core limit was not set.\n",
    );
  } finally {
    write.mockRestore();
  }
});
