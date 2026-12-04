import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { refuseDuringCeremony } from "../src/host.js";
import { VaultAuthenticators } from "../src/virtual-authenticator.js";

/**
 * The vault ceremonies' limits that need no Chrome: one ceremony per identity and site at a time,
 * and no devtools recording while one runs. The page and its DevTools session are stand-ins that
 * accept every WebAuthn call.
 */

function fakePage(url: string): Page {
  const page = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const frame = { url: () => url };
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string) => (method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "a1" } : {}),
    detach: async () => {},
  });
  Object.assign(page, {
    url: () => url,
    isClosed: () => false,
    frames: () => [frame],
    mainFrame: () => frame,
    context: () => ({ newCDPSession: async () => cdp }),
  });
  return page as unknown as Page;
}

const options = { allowed: () => true, passkeys: () => [], userVerified: true };

describe("vault ceremonies", () => {
  it("runs one ceremony per identity and site at a time, on any tab, and refuses devtools recordings meanwhile", async () => {
    const authenticators = new VaultAuthenticators();
    const first = await authenticators.open(fakePage("https://github.com/login"), "work/github", options);
    await expect(authenticators.open(fakePage("https://github.com/login"), "work/github", options)).rejects.toThrow(
      /runs on another tab now/,
    );
    expect(refuseDuringCeremony({ authenticators }, "browser_start_tracing")).toMatch(/cannot start while/);
    expect(refuseDuringCeremony({ authenticators }, "browser_click")).toBeUndefined();
    // Another site of the same identity is not held up.
    const other = await authenticators.open(fakePage("https://gitlab.com/login"), "work/gitlab", options);
    await first.close("done");
    await other.close("done");
    expect(refuseDuringCeremony({ authenticators }, "browser_start_tracing")).toBeUndefined();
    const again = await authenticators.open(fakePage("https://github.com/login"), "work/github", options);
    await again.close("done");
  });
});
