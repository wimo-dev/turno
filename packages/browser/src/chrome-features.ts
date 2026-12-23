/**
 * The Chrome features Playwright turns off, as turno passes them.
 *
 * Playwright starts Chrome with one `--disable-features=` list (its `chromiumSwitches`). Chrome
 * reads only the last `--disable-features` it is given, so turno drops Playwright's switch and
 * passes the same list itself, with the features its own presets turn off added (`tuning.ts`).
 * The list goes before the user's own launch args, so a `--disable-features` there still wins.
 * `ThirdPartyStoragePartitioning` stays on, as in a person's Chrome: patchright-core 1.66 already
 * leaves it out, and the test below fails if a later release puts it back.
 *
 * The list is a copy of Playwright's: `test/chrome-features.test.ts` reads the installed
 * patchright-core and fails when they drift apart after an update.
 */

/** The feature turno leaves on. */
export const KEPT_FEATURE = "ThirdPartyStoragePartitioning";

/** Playwright's `disabledFeatures` (patchright-core 1.66), in its order. */
export const PLAYWRIGHT_DISABLED_FEATURES: readonly string[] = Object.freeze([
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "HttpsUpgrades",
  "HttpsFirstBalancedModeAutoEnable",
  "LensOverlay",
  "PaintHolding",
  "SuppressFullscreenFromUnfocusedView",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "TcpPortRandomizationWin",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "PreconnectToSearch",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
]);

/**
 * The switches for a Chrome turno launches: Playwright's list to drop, and the one to pass, with
 * `extra` features turned off as well (the low-resource preset's, `tuning.ts`).
 */
export function storagePartitioningArgs(extra: readonly string[] = []): {
  ignoreDefaultArgs: string[];
  args: string[];
} {
  const features = [...PLAYWRIGHT_DISABLED_FEATURES.filter((f) => f !== KEPT_FEATURE), ...extra];
  return {
    ignoreDefaultArgs: [`--disable-features=${PLAYWRIGHT_DISABLED_FEATURES.join(",")}`],
    args: [`--disable-features=${[...new Set(features)].join(",")}`],
  };
}

/** The default switch for software WebGL (`chromiumSwitches` in patchright-core), dropped outside macOS. */
export const UNSAFE_SWIFTSHADER = "--enable-unsafe-swiftshader";

/** The switches of patchright-core's defaults turno drops: software WebGL outside macOS, where 1.64.3 did not pass it. */
export function droppedChromeDefaults(platform = process.platform): string[] {
  return platform === "darwin" ? [] : [UNSAFE_SWIFTSHADER];
}
