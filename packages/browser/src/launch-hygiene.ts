/**
 * The two launch flags turno never wants, and the helper that takes them out of a launch; why.
 *
 * `--test-type` silences Chrome's "you are using an unsupported command-line flag" bubble; Chrome
 * for Testing carries it in its own defaults. `--disable-ipc-flooding-protection` lifts the
 * throttle Chrome puts on a page that floods IPC, which a page can detect by flooding it. Neither
 * changes anything a site needs from the browser, and both are marks a bot check can read from
 * `navigator` or by timing. A host removes them from the launch options before Chrome starts, and
 * `test/native-launch.test.ts` checks that every module which composes launch arguments leaves
 * them out.
 */

export const REFUSED_LAUNCH_FLAGS = ["--test-type", "--disable-ipc-flooding-protection"] as const;

/** The flag's name without its value: `--test-type=webdriver` is `--test-type`. */
export function flagName(arg: string): string {
  const eq = arg.indexOf("=");
  return eq > 0 ? arg.slice(0, eq) : arg;
}

/** The launch arguments without the refused flags, and the ones it took out. */
export function withoutRefusedFlags(args: readonly string[]): { args: string[]; removed: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const arg of args) {
    if ((REFUSED_LAUNCH_FLAGS as readonly string[]).includes(flagName(arg))) removed.push(arg);
    else kept.push(arg);
  }
  return { args: kept, removed };
}

interface LaunchOptionsLike {
  args?: string[];
  ignoreDefaultArgs?: string[] | boolean;
}

/** The shape a launch config has for this purpose: a browser object with launch options. */
export interface ConfigLike {
  browser: { launchOptions: LaunchOptionsLike };
}

/**
 * A launch config with the refused flags out of both lists, and the browser object touched only
 * when there was one to take out. A boolean `ignoreDefaultArgs` says "drop all of Chrome's
 * defaults", which removes the flags as well; it stays a boolean. The generic keeps the caller's
 * type, so a `McpConfig` goes back as a `McpConfig` whose launch options the helper edited.
 */
export function withoutRefusedLaunchOptions<T extends ConfigLike>(config: T): T {
  const lo = config.browser.launchOptions;
  const args = withoutRefusedFlags(lo.args ?? []);
  const ignored = Array.isArray(lo.ignoreDefaultArgs) ? withoutRefusedFlags(lo.ignoreDefaultArgs) : undefined;
  if (args.removed.length === 0 && (ignored === undefined || ignored.removed.length === 0)) return config;
  const launchOptions = {
    ...lo,
    ...(lo.args !== undefined ? { args: args.args } : {}),
    ...(ignored !== undefined && Array.isArray(lo.ignoreDefaultArgs) ? { ignoreDefaultArgs: ignored.args } : {}),
  };
  const next = { ...config, browser: { ...config.browser, launchOptions } };
  return next as T;
}
