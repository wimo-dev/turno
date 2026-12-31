import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addIdentity } from "../src/identities.js";
import { loginTool } from "../src/login-tool.js";
import { Redactor, SAVED_AUTOCOMPLETE, VaultGuard } from "../src/redact.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_login` finds each field again by its login selector to fill it, after the vault guard
 * marked it (`VaultGuard.markFields`), which turns a text field's autocomplete off. A username or
 * one-time code input that only its autocomplete names is still found then, by the autocomplete
 * marking kept (`SAVED_AUTOCOMPLETE`). A stand-in page, without a browser, whose inputs match the
 * real selectors by their attributes and are marked by the guard's own page function; the same
 * pages in a real Chrome are in login-tool.test.ts. The same stand-in checks that a page that
 * removes the password input does not get the password in a PIN input the call filled.
 */

const ORIGIN = "https://shop.example";
const LOGIN = `${ORIGIN}/login`;
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";
const PIN = "4826";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/** A stand-in input: its attributes, and the value filled into it. */
class Input {
  readonly tagName = "INPUT";
  readonly ownerDocument = { location: { origin: ORIGIN } };
  readonly form = null;
  /** Its snapshot ref, for a field the model names. */
  ref?: string;
  value = "";
  /** Runs once a value is filled in, as a page reacting to typing would. */
  onFill?: () => void;
  readonly attrs: Map<string, string>;

  constructor(attrs: Record<string, string>) {
    this.attrs = new Map(Object.entries(attrs));
  }
  get type(): string {
    return (this.attrs.get("type") ?? "text").toLowerCase();
  }
  get autocomplete(): string {
    return this.attrs.get("autocomplete") ?? "";
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  closest(): null {
    return null;
  }
}

/** One `[name]`, `[name="v"]`, `[name~="v" i]` or `[name*="v" i]` of a selector. */
const ATTR = /\[([\w-]+)(?:([~*]?=)"([^"]*)"( i)?)?\]/y;

/**
 * Whether `input` matches `selector`, a list of `input` with attribute selectors and
 * `:not([...])`, the shapes the login selectors use. Any other shape throws, so a selector the
 * stand-in cannot read never passes for no match.
 */
function matches(input: Input, selector: string): boolean {
  return selector.split(", ").some((one) => {
    if (one === "input") return true;
    if (!one.startsWith("input")) return false;
    let at = "input".length;
    while (at < one.length) {
      const not = one.startsWith(":not(", at);
      if (not) at += ":not(".length;
      ATTR.lastIndex = at;
      const m = ATTR.exec(one);
      if (!m) throw new Error(`the stand-in page cannot read the selector ${one}`);
      at = ATTR.lastIndex + (not ? 1 : 0);
      const [, name, op, want, i] = m;
      const raw = input.getAttribute(name!);
      const fold = (s: string) => (i ? s.toLowerCase() : s);
      const has =
        raw !== null &&
        (op === undefined ||
          (op === "=" && fold(raw) === fold(want!)) ||
          (op === "~=" && fold(raw).split(/\s+/).includes(fold(want!))) ||
          (op === "*=" && fold(raw).includes(fold(want!))));
      if (has === not) return false;
    }
    return true;
  });
}

/**
 * A page of one frame of `inputs`, whose locators find their inputs again at each call, as
 * Playwright's do. `beforeFill` runs as each fill starts, before its locator finds its input.
 */
function pageOf(inputs: Input[], beforeFill?: (call: number) => void) {
  let fills = 0;
  // An element handle stands for its input in an evaluate argument.
  const handles = new WeakMap<object, Input | null>();
  const unwrap = (arg: unknown) => (arg && typeof arg === "object" && handles.has(arg) ? handles.get(arg) : arg);
  const handle = (input: Input | null) => {
    const h = { ownerFrame: async () => frame, dispose: async () => {} };
    handles.set(h, input);
    return h;
  };
  const frame = {
    url: () => LOGIN,
    locator: (selector: string) => locator(() => inputs.filter((i) => matches(i, selector))),
  };
  function locator(find: () => Input[]): Record<string, unknown> {
    const one = () => {
      const input = find()[0];
      if (!input) throw new Error("locator.fill: Timeout 5000ms exceeded.");
      return input;
    };
    return {
      filter: () => locator(find),
      first: () => locator(() => find().slice(0, 1)),
      count: async () => find().length,
      fill: async (value: string) => {
        beforeFill?.(++fills);
        const input = one();
        input.value = value;
        input.onFill?.();
      },
      press: async () => {
        one();
        submitted = true;
      },
      elementHandle: async () => (find()[0] ? handle(find()[0]!) : null),
      // The form of a field: none, as in a page whose sign-in has no form.
      evaluateHandle: async () => handle(null),
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(one(), unwrap(arg)),
    };
  }
  return {
    url: () => LOGIN,
    frames: () => [frame],
    waitForLoadState: async () => {},
    getByRef: (ref: string) => locator(() => inputs.filter((i) => i.ref === ref)),
  };
}

let sb: Sandbox;
let inputs: Input[] = [];
/** Enter was pressed in a filled field: the form was submitted. */
let submitted = false;
beforeEach(() => {
  sb = sandbox();
  addIdentity("acct", sb.env);
  // What the guard's page function reads of the document: no shadow roots, no other fields.
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("document", { querySelectorAll: () => inputs });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as Record<string, unknown>).__turnoVaultFilled;
  sb.cleanup();
});

/** browser_login of site `shop` on a page of `inputs`; its result or error text, and whether it failed. */
async function login(
  page: Input[],
  o: { totp?: boolean; pin?: Input; submit?: boolean; beforeFill?: (call: number) => void } = {},
) {
  inputs = page;
  submitted = false;
  const store = memorySecretStore();
  await vaultAdd(
    "acct",
    "shop",
    {
      urls: [LOGIN],
      username: USERNAME,
      password: PASSWORD,
      ...(o.totp ? { totp: TOTP } : {}),
      ...(o.pin ? { fields: { pin: PIN } } : {}),
    },
    { env: sb.env, store },
  );
  vaultSetSubmit("acct", o.submit ? "auto" : "confirm", { env: sb.env });
  const guard = new VaultGuard();
  const ctx = {
    config: {},
    stock: { currentPage: () => pageOf(page, o.beforeFill), call: async () => ({ content: [] }) },
    vault: {
      identity: { id: "acct", env: sb.env },
      redactor: new Redactor(),
      // The guard's own marking of the fields; holding the page needs a real one.
      guard: { mark: () => {}, markFields: (fields: never) => guard.markFields(fields) },
      store,
    },
  };
  try {
    const params = { site: "shop", ...(o.pin?.ref ? { fields: { pin: o.pin.ref } } : {}) };
    const result = await loginTool().handle(ctx as never, params);
    const text = result.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
    return { text, error: result.isError === true };
  } catch (error) {
    return { text: String((error as Error).message), error: true };
  }
}

const account = () => new Input({ name: "acct", type: "text", autocomplete: "username" });
const password = () => new Input({ name: "password", type: "password" });

describe("browser_login on fields that only their autocomplete names", () => {
  it.each(["username", "email", "username webauthn"])(
    "fills a username input that only its autocomplete %s names",
    async (token) => {
      const user = new Input({ name: "acct", type: "text", autocomplete: token });
      const pass = password();
      const { text, error } = await login([user, pass]);
      expect(error, text).toBe(false);
      expect(text).toContain("Filled the username and password");
      expect(user.value).toBe(USERNAME);
      expect(pass.value).toBe(PASSWORD);
      // Marked as before: its autocomplete is off, and its own is kept beside it.
      expect(user.getAttribute("autocomplete")).toBe("off");
      expect(user.getAttribute(SAVED_AUTOCOMPLETE)).toBe(token);
    },
  );

  it("fills a one-time code input whose name does not say code", async () => {
    const code = new Input({ name: "token", autocomplete: "one-time-code", inputmode: "numeric" });
    const { text, error } = await login([code], { totp: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the one-time code");
    expect(code.value).toMatch(/^\d{6}$/);
  });

  it("keeps the autocomplete it saved when a field is marked again", async () => {
    // Marked by an earlier call on the same page: its autocomplete is off already.
    const again = account();
    again.attrs.set("autocomplete", "off");
    again.attrs.set(SAVED_AUTOCOMPLETE, "username");
    const { text, error } = await login([again, password()]);
    expect(error, text).toBe(false);
    expect(again.getAttribute(SAVED_AUTOCOMPLETE)).toBe("username");
    expect(again.value).toBe(USERNAME);
  });

  it("fills the username a re-render left in place, its attributes back to the page's own", async () => {
    const user = account();
    const pass = password();
    const { text, error } = await login([user, pass], {
      // A morphing re-render between the marking and the username's fill (fill 1): it takes off
      // every attribute the page did not render and puts the page's own back.
      beforeFill: (call) => {
        if (call === 1) {
          user.attrs.delete(SAVED_AUTOCOMPLETE);
          user.attrs.set("autocomplete", "username");
        }
      },
    });
    expect(error, text).toBe(false);
    expect(user.value).toBe(USERNAME);
    expect(pass.value).toBe(PASSWORD);
  });
});

describe("browser_login when the page removes the password input", () => {
  /** A sign-in with a PIN in a password input of its own, after the password input. */
  const pinPage = () => {
    const user = account();
    const pass = password();
    const pin = new Input({ name: "pin", type: "password" });
    pin.ref = "e9";
    return { user, pass, pin, page: [user, pass, pin] };
  };

  it("stops before the password goes into the PIN input the call filled, and submits nothing", async () => {
    const { user, pass, pin, page } = pinPage();
    // The PIN is filled first; the page drops its password input as the username is typed.
    user.onFill = () => {
      if (page.includes(pass)) page.splice(page.indexOf(pass), 1);
    };
    const { text, error } = await login(page, { pin, submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("the page removed the password field");
    expect(text).toContain("nothing was submitted");
    expect(submitted).toBe(false);
    // The PIN input never takes the password, and what the call filled is emptied.
    expect(pin.value).toBe("");
    expect(user.value).toBe("");
    expect(text).not.toContain(PIN);
    expect(text).not.toContain(PASSWORD);
  });

  it("fills the password input a re-render put in place of the old one", async () => {
    const { user, pass, pin, page } = pinPage();
    const fresh = password();
    user.onFill = () => {
      if (page.includes(pass)) page.splice(page.indexOf(pass), 1, fresh);
    };
    const { text, error } = await login(page, { pin, submit: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the pin, username and password");
    expect(fresh.value).toBe(PASSWORD);
    expect(pin.value).toBe(PIN);
    expect(submitted).toBe(true);
  });
});
