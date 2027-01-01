/**
 * Does a pull request need the macOS check? ci.yml's build job writes the changed paths
 * (`git diff -z`) to a file and runs `node scripts/macos-scope.mjs <file>`, which prints why macOS
 * runs, or nothing, and fails on a list it cannot read (the job then fails, and the check runs).
 * The `macos` label runs it whatever this says. CONTRIBUTING.md (macOS) says what goes in
 * MACOS_PATHS and what in MACOS_LEFT_OUT; each entry says why. Dependencies and the scripts that
 * only read macOS runs are not listed: the nightly and the version pull request check every
 * change on macOS.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Each file with why it needs macOS. */
export const MACOS_PATHS = [
  // The mcpd and rotate services.
  { path: "packages/turno/src/mcpd/launchd.ts", why: "mcpd's LaunchAgent: writes its plist and drives launchctl" },
  { path: "packages/turno/src/mcpd/service.ts", why: "picks launchd on macOS, systemd on Linux" },
  { path: "packages/turno/src/cli/commands/rotate-service.ts", why: "the rotate service, a LaunchAgent on macOS" },
  // The secret store and system readings.
  { path: "packages/core/src/secrets.ts", why: "the login Keychain store, through the macOS keychain command" },
  { path: "packages/core/src/memory.ts", why: "memory pressure from sysctl kern.memorystatus_vm_pressure_level" },
  { path: "packages/core/src/paths.ts", why: "folds case and Unicode form on macOS, as APFS does" },
  { path: "packages/browser/src/session-workspace.ts", why: "compares workspace paths without case on macOS" },
  { path: "packages/browser/src/display.ts", why: "reads the screen size through osascript" },
  { path: "packages/browser/src/notify.ts", why: "shows notifications through osascript" },
  { path: "packages/browser/src/system-proxy.ts", why: "reads the system proxy with scutil" },
  { path: "packages/browser/src/defaults.ts", why: "reads AppleLocale for the browser language on macOS" },
  // Other processes, read with the BSD ps and lsof.
  { path: "packages/browser/src/runtime-stats.ts", why: "process start times from ps -o lstart" },
  { path: "packages/browser/src/destroy.ts", why: "reads another process's environment with ps -E" },
  { path: "packages/core/src/process.ts", why: "the process table every reader shares, from BSD ps -A -ww on macOS" },
  { path: "packages/turno/src/core/rotate/sessions.ts", why: "reads a session's environment with ps -E" },
  { path: "packages/turno/src/mcpd/hello.ts", why: "reads a client's command line with /bin/ps on macOS" },
  { path: "packages/turno/src/mcpd/peerpid.ts", why: "finds a socket's peer with lsof, /proc on Linux" },
  { path: "packages/turno/src/mcpd/peer-check.ts", why: "the lsof mode of the peer check, used on macOS" },
  { path: "packages/turno/src/mcpd/instances.ts", why: "a process's folder through lsof where there is no /proc" },
  // Chrome, its profiles and its keyboard.
  { path: "packages/browser/src/browsers.ts", why: "Chrome, Edge, Brave and Chromium .app bundles per platform" },
  {
    path: "packages/browser/src/driver-patches/cbor-pipe.ts",
    why: "reads the browser's name and version from the app's Info.plist on macOS",
  },
  { path: "packages/browser/src/dock-tile.ts", why: "sets the Dock tile of the identity's Chrome, only on macOS" },
  {
    path: "packages/browser/src/engine-attach.ts",
    why: "the user's Chrome profile under ~/Library/Application Support",
  },
  { path: "packages/browser/src/engine-camoufox.ts", why: "Camoufox's cache folder and its .app binary on macOS" },
  { path: "packages/browser/src/chrome-features.ts", why: "Chrome flags that differ on macOS (no SwiftShader)" },
  {
    path: "packages/browser/src/playwright-sockets.ts",
    why: "Playwright's socket folder, too long for a Unix socket under macOS's long TMPDIR",
  },
  {
    path: "packages/browser/src/engine-lightpanda.ts",
    why: "its socket folder (socketDir), within macOS's 104-byte socket path limit",
  },
  {
    path: "packages/browser/src/cli/commands.ts",
    why: "identity add gives a person at a terminal the system Keychain on macOS",
  },
  { path: "packages/browser/src/human-input.ts", why: "select-all is ControlOrMeta+a: Meta on macOS" },
  {
    path: "packages/browser/src/action-wait.ts",
    why: "the wait depends on how each system orders frames, timers and messages: #654 skipped macOS and main went red there, so #671 listed it",
  },
  { path: "packages/browser/test/helpers/chrome.ts", why: "where the browser tests find Chrome on each platform" },
  { path: "packages/turno/test/browser-do-chrome.test.ts", why: "its own table of where Chrome is on each platform" },
  // Launchers.
  {
    path: "packages/browser/src/driver-patches/orphan-guard.ts",
    why: "starts a watchdog in Chrome's macOS process group",
  },
  { path: "packages/turno/src/cli/commands/open.ts", why: "opens a Chrome profile with open -a on macOS" },
  { path: "packages/turno/src/cli/launchers.ts", why: "the turno-open launcher: open on macOS, xdg-open on Linux" },
  { path: "packages/browser/src/cli/app-window.ts", why: "app windows through open -n -b <bundle>" },
  { path: "packages/browser/src/cli/context.ts", why: "opens a URL with open on macOS" },
  { path: "packages/turno/src/cli/commands/handoff.ts", why: "copies the command with pbcopy" },
  // Fonts and terminals.
  { path: "packages/turno/src/ui/fonts.ts", why: "the user font folder, ~/Library/Fonts on macOS" },
  { path: "packages/turno/src/ui/terminals.ts", why: "terminal apps found in /Applications" },
  { path: "packages/turno/src/cli/commands/ui.ts", why: "looks for the font in /Library/Fonts" },
  // Tests whose assertions branch on darwin.
  { path: "packages/browser/test/chrome-lifecycle.test.ts", why: "runs Chrome headed on macOS" },
  { path: "packages/browser/test/policy.test.ts", why: "asserts the case and Unicode folding of macOS" },
  { path: "packages/browser/test/runtime-stats.test.ts", why: "reads real process start times on macOS" },
  {
    path: "packages/core/test/process.test.ts",
    why: "reads this process from the real process table, BSD ps on macOS",
  },
  // The stand-in for the macOS keychain command: a real Keychain call can open a dialog that
  // blocks the session, and only a Mac would show the guard failing.
  { path: "packages/core/test/helpers/global-setup.ts", why: "the refusing stand-in for the macOS keychain command" },
  {
    path: "packages/browser/test/helpers/global-setup.ts",
    why: "the refusing stand-in for the macOS keychain command",
  },
  { path: "packages/turno/test/helpers/global-setup.ts", why: "the refusing stand-in for the macOS keychain command" },
  { path: "packages/turno/test/init.test.ts", why: "expects the LaunchAgent folder on macOS" },
  { path: "packages/turno/test/mcpd-daemon.test.ts", why: "installs and removes the launchd service on macOS" },
  { path: "packages/turno/test/mcpd-hello.test.ts", why: "reads real peers with lsof and ps on macOS" },
  { path: "packages/turno/test/picker.test.ts", why: "expects open's --profile-directory on macOS" },
  { path: "packages/turno/test/rotate-service.test.ts", why: "expects the rotate LaunchAgent on macOS" },
  { path: "packages/turno/test/undo-uninstall.test.ts", why: "expects the plists to be removed on macOS" },
  // What decides when the macOS jobs run.
  { path: ".github/workflows/ci.yml", why: "defines the macOS jobs and their runner" },
  { path: "scripts/macos-scope.mjs", why: "this list" },
];

/**
 * Files that name darwin or a macOS tool in code yet are left out of the list, each with why. The
 * test of this list scans every package's src (and its tests, for a branch on the host being
 * darwin) and fails on a file in neither list, so a new one needs a decision.
 */
export const MACOS_LEFT_OUT = [
  {
    path: "packages/browser/src/native-core.ts",
    why: "picks the shared library's file by platform; the loader tests run on every platform's job",
  },
  {
    path: "packages/browser/src/doctor.ts",
    why: "picks the text of a doctor check by its platform argument, tested per platform on Linux",
  },
  {
    path: "packages/browser/src/network.ts",
    why: "picks a user agent string by platform, tested per platform on Linux, and adds a hint sentence on the host",
  },
  {
    path: "packages/turno/src/cli/diagnostics.ts",
    why: "picks which service path to show by its platform argument, tested per platform on Linux",
  },
  { path: "packages/turno/src/cli/commands/doctor.ts", why: "names pbcopy only in its help text" },
  { path: "packages/turno/src/cli/commands/rotate.ts", why: "names the LaunchAgent path only in its help text" },
  { path: "packages/turno/src/mcpd/importer.ts", why: "names launchctl setenv only in an advice message" },
  { path: "packages/turno/src/cli/topics.ts", why: "names /Applications only in the help text of two variables" },
];

/** Why the changed paths need macOS, or undefined when none does. */
export function macosReason(changed) {
  for (const file of changed) {
    const hit = MACOS_PATHS.find(({ path }) => path === file);
    if (hit) return `${file}: ${hit.why}`;
  }
  return undefined;
}

/**
 * The paths of `git diff -z --name-only`: each ends in a NUL. A non-empty list without one was
 * written another way (without -z, paths one per line), and would match nothing: that is an error,
 * not "no path needs macOS".
 */
export function changedPaths(text) {
  if (text && !text.includes("\0"))
    throw new Error("the list of changed paths has no NUL separator: was it written by git diff -z?");
  return text.split("\0").filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [list] = process.argv.slice(2);
  if (!list) {
    console.error("usage: macos-scope.mjs <file of NUL-separated changed paths>");
    process.exit(2);
  }
  try {
    const reason = macosReason(changedPaths(readFileSync(list, "utf8")));
    if (reason) console.log(reason);
  } catch (error) {
    console.error(`macos-scope: ${error.message}`);
    process.exit(1);
  }
}
