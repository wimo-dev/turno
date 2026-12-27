import module from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compileCacheDir, enableCompileCache } from "../src/compile-cache.js";

describe("compile cache", () => {
  it("lives in the user cache dir, next to turno's own", () => {
    expect(compileCacheDir({ XDG_CACHE_HOME: "/x/cache", HOME: "/home/a" })).toBe(
      join("/x/cache", "turno", "node-compile-cache"),
    );
    expect(compileCacheDir({ HOME: "/home/a" })).toBe(join("/home/a", ".cache", "turno", "node-compile-cache"));
  });

  it("never throws, whatever the folder", () => {
    expect(() => enableCompileCache({ HOME: "/dev/null/not-a-folder" })).not.toThrow();
  });

  it("leaves NODE_COMPILE_CACHE to Node, which never falls back to the shared temp dir then", () => {
    const enable = vi.fn();
    const m = module as { enableCompileCache?: unknown };
    const saved = m.enableCompileCache;
    m.enableCompileCache = enable;
    try {
      enableCompileCache({ NODE_COMPILE_CACHE: "/dev/null/bad", HOME: "/home/a" });
      expect(enable).not.toHaveBeenCalled();
      enableCompileCache({ XDG_CACHE_HOME: "/x/cache" });
      expect(enable).toHaveBeenCalledWith(join("/x/cache", "turno", "node-compile-cache"));
    } finally {
      m.enableCompileCache = saved;
    }
  });
});
