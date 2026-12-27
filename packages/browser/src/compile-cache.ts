import module from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where Node keeps turno-browser's compiled code between runs: the user cache dir
 * ($XDG_CACHE_HOME/turno, else ~/.cache/turno), the folder turno's own CLI uses, never the shared
 * temp dir Node uses by default.
 */
export function compileCacheDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "turno", "node-compile-cache");
}

/**
 * Turn on Node's on-disk compile cache (module.enableCompileCache, Node 22.8+), so later runs
 * skip compiling the modules they import: an agent runs `turno-browser do` again and again, and
 * each run starts a new Node. The entries call it before they import the rest of the program.
 * NODE_COMPILE_CACHE picks another folder and NODE_DISABLE_COMPILE_CACHE turns it off, as for any
 * Node program. A Node without the API, or a cache that cannot be written, only makes a start a
 * little slower.
 */
export function enableCompileCache(env: NodeJS.ProcessEnv = process.env): void {
  // Node reads NODE_COMPILE_CACHE itself when it starts; asking again here would fall back to
  // the shared temp dir when that folder cannot be used.
  if (env.NODE_COMPILE_CACHE) return;
  const enable = (module as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache;
  if (typeof enable !== "function") return;
  try {
    enable(compileCacheDir(env));
  } catch {
    /* never fail a start over the cache */
  }
}
