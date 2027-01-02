import { afterEach, describe, expect, it, vi } from "vitest";
import { addIdentity } from "../src/identities.js";
import { loginTool } from "../src/login-tool.js";
import { Redactor, VaultGuard } from "../src/redact.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

describe("browser_login autocomplete=username", () => {
  let sb: Sandbox | undefined;

  afterEach(() => {
    sb?.cleanup();
    sb = undefined;
  });

  it("fills a username field found only by autocomplete=username before setting autocomplete=off", async () => {
    sb = sandbox();
    addIdentity("test-id", sb.env);
    const store = memorySecretStore();
    await vaultAdd(
      "test-id",
      "local",
      {
        urls: ["https://example.test/login"],
        username: "alice",
        password: "secret-password",
      },
      { env: sb.env, store },
    );
    vaultSetSubmit("test-id", "confirm", { env: sb.env });

    const attrs: Record<string, string> = { type: "text", autocomplete: "username" };
    let filledValue: string | undefined;

    const fakeElement = {
      tagName: "INPUT",
      type: "text",
      ownerDocument: { location: { origin: "https://example.test" } },
      closest: () => null,
      getAttribute: (name: string) => attrs[name] ?? null,
      setAttribute: (name: string, val: string) => {
        attrs[name] = val;
      },
    };

    const matchesSelector = () => attrs.autocomplete === "username";
    const usernameLocator = {
      count: async () => (matchesSelector() ? 1 : 0),
      filter: () => usernameLocator,
      first: () => usernameLocator,
      evaluate: async (fn: (el: typeof fakeElement) => unknown) => {
        if (!matchesSelector()) throw new Error("not found");
        return fn(fakeElement);
      },
      fill: async (val: string) => {
        if (!matchesSelector()) {
          throw new Error("locator.fill: Timeout 5000ms exceeded");
        }
        filledValue = val;
      },
      press: async () => {},
      inputValue: async () => filledValue ?? "",
    };

    const emptyLocator = {
      count: async () => 0,
      filter: () => emptyLocator,
      first: () => emptyLocator,
    };

    const frame = {
      url: () => "https://example.test/login",
      evaluate: async () => {},
      locator: (selector: string) => (selector.includes("username") ? usernameLocator : emptyLocator),
    };

    const page = {
      url: () => "https://example.test/login",
      mainFrame: () => frame,
      frames: () => [frame],
      on: () => {},
      once: () => {},
      off: () => {},
    };

    const redactor = new Redactor();
    const guard = new VaultGuard();
    const markFieldsSpy = vi.spyOn(guard, "markFields").mockResolvedValue(undefined);

    const ctx = {
      config: {},
      stock: { currentPage: () => page, call: async () => ({ content: [] }) },
      vault: {
        identity: { id: "test-id", env: sb.env },
        redactor,
        guard,
        store,
      },
    };

    const result = await loginTool().handle(ctx as never, { site: "local" });
    expect(result.isError).toBeFalsy();
    expect(markFieldsSpy).toHaveBeenCalledOnce();
    expect(filledValue).toBe("alice");
    expect(attrs.autocomplete).toBe("off");
  });
});
