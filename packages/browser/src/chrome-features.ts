/** Upstream already keeps storage partitioning enabled. Mirror its effective list so
 * extra features can be added to the same switch without losing upstream defaults.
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

/** Keep the platform defaults from 1.64.3. */
export function droppedChromeDefaults(platform = process.platform): string[] {
  return platform === "darwin" ? [] : [UNSAFE_SWIFTSHADER];
}
