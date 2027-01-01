import { describe, expect, it } from "vitest";
import {
  REFUSED_LAUNCH_FLAGS,
  flagName,
  withoutRefusedFlags,
  withoutRefusedLaunchOptions,
} from "../src/launch-hygiene.js";

/**
 * Launch hygiene: the two flags Chrome marks a browser with (a test build, IPC flooding allowed)
 * never reach a launch, whatever config a server, an identity or an engine composed.
 */

describe("launch hygiene", () => {
  it("takes out the refused flags, with or without a value", () => {
    const { args, removed } = withoutRefusedFlags([
      "--disable-blink-features=AutomationControlled",
      "--test-type",
      "--disable-ipc-flooding-protection=1",
      "--lang=en-US",
    ]);
    expect(args).toEqual(["--disable-blink-features=AutomationControlled", "--lang=en-US"]);
    expect(removed).toHaveLength(2);
  });

  it("does not touch a flag that only starts like one", () => {
    expect(flagName("--test-type-x")).toBe("--test-type-x");
    expect(withoutRefusedFlags(["--test-type-x"]).removed).toEqual([]);
  });

  it("rebuilds the config only when there is something to take out", () => {
    const config = {
      server: {},
      browser: { launchOptions: { args: ["--test-type"], headless: false }, contextOptions: {} },
    };
    const cleaned = withoutRefusedLaunchOptions(config);
    expect(cleaned).not.toBe(config);
    expect(cleaned.browser.launchOptions.args).toEqual([]);
    expect(cleaned.browser.launchOptions.headless).toBe(false);
    expect(cleaned.browser.contextOptions).toEqual({});
    const same = { server: {}, browser: { launchOptions: { args: ["--lang=en-US"] } } };
    expect(withoutRefusedLaunchOptions(same)).toBe(same);
  });

  it("cleans the arguments kept from Chrome's defaults too, and keeps a boolean", () => {
    const config = {
      browser: { launchOptions: { ignoreDefaultArgs: ["--test-type", "--use-mock-keychain"], args: [] } },
    };
    expect(withoutRefusedLaunchOptions(config).browser.launchOptions.ignoreDefaultArgs).toEqual([
      "--use-mock-keychain",
    ]);
    const all = { browser: { launchOptions: { ignoreDefaultArgs: true, args: [] } } };
    expect(withoutRefusedLaunchOptions(all).browser.launchOptions.ignoreDefaultArgs).toBe(true);
  });

  it("names the two flags the native plan keeps out", () => {
    expect([...REFUSED_LAUNCH_FLAGS]).toEqual(["--test-type", "--disable-ipc-flooding-protection"]);
  });
});
