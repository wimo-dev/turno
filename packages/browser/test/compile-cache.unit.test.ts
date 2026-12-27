import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
});
