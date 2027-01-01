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
 * removes the password input does not get the password in a PIN input the call filled, and that
 * a stop empties the inputs it filled and says which it could not.
 */

const ORIGIN = "https://shop.example";
const LOGIN = `${ORIGIN}/login`;
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";
const PIN = "4826";
const KEY = "K-5519";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/** A stand-in input: its attributes, and the value filled into it. */
class Input {
  readonly tagName = "INPUT";
  readonly ownerDocument = { location: { origin: ORIGIN }, querySelectorAll: () => [] };
  readonly id = "";
  readonly form = null;
  /** Its snapshot ref, for a field the model names. */
  ref?: string;
  value = "";
  /** Its isEditable read fails, as on a page that closed. */
  editableFails?: boolean;
  /** Runs once a value is filled in, as a page reacting to typing would. */
  onFill?: () => void;
  /** Runs once its isEditable is read. */
  onEditableRead?: () => void;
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
  /** In the page, as a node the page did not remove. */
  get isConnected(): boolean {
    return inputs.includes(this);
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
  const unwrap = (arg: unknown): unknown => {
    if (!arg || typeof arg !== "object") return arg;
    if (handles.has(arg)) return handles.get(arg);
    // A handle in an object argument stands for its input too, as in Playwright.
    if (Object.getPrototypeOf(arg) !== Object.prototype) return arg;
    return Object.fromEntries(Object.entries(arg).map(([k, v]) => [k, unwrap(v)]));
  };
  // As Playwright's: a disabled or read-only input takes no input.
  const editable = (input: Input) => !input.hasAttribute("disabled") && !input.hasAttribute("readonly");
  const detached = (name: string) => new Error(`elementHandle.${name}: Element is not attached to the DOM`);
  // As Playwright's: an input that is missing or takes no input is waited for until the call's
  // timeout (on the test's clock).
  const timedOut = (name: string, o?: { timeout?: number }) => {
    const timeout = o?.timeout ?? 0;
    waited += timeout;
    if (vi.isFakeTimers()) vi.advanceTimersByTime(timeout);
    return new Error(`locator.${name}: Timeout ${timeout}ms exceeded.`);
  };
  // An element handle keeps its own node: it does not find an input again, as a locator does.
  const handle = (input: Input | null) => {
    const h = {
      ownerFrame: async () => frame,
      // On a page that stopped answering, a disposal may never return.
      dispose: () => (hangDispose ? new Promise<void>(() => {}) : Promise.resolve(void live.delete(h))),
      fill: async (value: string, o?: { timeout?: number }) => {
        beforeFill?.(++fills);
        if (!input?.isConnected) throw detached("fill");
        if (!editable(input)) throw timedOut("fill", o);
        input.value = value;
        input.onFill?.();
      },
      // A node the page removed still has its value.
      inputValue: async () => input?.value ?? "",
      evaluate: async (fn: (el: Input | null, arg: unknown) => unknown, arg?: unknown) => {
        pageArgs.push(arg);
        return fn(input, unwrap(arg));
      },
    };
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
    const found = (name: string, o?: { timeout?: number }) => {
      const input = find()[0];
      if (input) return input;
      throw timedOut(name, o);
    };
    return {
      filter: () => locator(find),
      first: () => locator(() => find().slice(0, 1)),
      nth: (i: number) => locator(() => find().slice(i, i + 1)),
      count: async () => find().length,
      isVisible: async () => find().length > 0,
      evaluateAll: async (fn: (els: Input[], arg: unknown) => unknown, arg?: unknown) => fn(find(), unwrap(arg)),
      fill: async (value: string, o?: { timeout?: number }) => {
        beforeFill?.(++fills);
        const input = found("fill", o);
        // A fill waits for the input to take input, until its timeout.
        if (!editable(input)) throw timedOut("fill", o);
        input.value = value;
        input.onFill?.();
      },
      press: async () => {
        one();
        submitted = true;
      },
      inputValue: async (o?: { timeout?: number }) => found("inputValue", o).value,
      isEditable: async (o?: { timeout?: number }) => {
        const input = found("isEditable", o);
        if (input.editableFails) throw new Error("locator.isEditable: Target page, context or browser has been closed");
        input.onEditableRead?.();
        return editable(input);
      },
      elementHandle: async (o?: { timeout?: number }) => {
        const input = find()[0];
        if (!input) throw timedOut("elementHandle", o);
        const h = handle(input);
        live.add(h);
        taken++;
        return h;
      },
      // The form of a field: none, as in a page whose sign-in has no form.
      evaluateHandle: async () => handle(null),
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => {
        pageArgs.push(arg);
        return fn(one(), unwrap(arg));
      },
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
/** The arguments of every page function the call ran on a field. */
let pageArgs: unknown[] = [];
/** The ms the call's field reads and fills waited for an input that was not there. */
let waited = 0;
/** The element handles the call took and has not disposed, and how many it took. */
const live = new Set<object>();
let taken = 0;
/** The handles the guard keeps for the page's hold (`VaultGuard.keepNodes`). */
const guarded = new Set<object>();
/** Every element handle's disposal hangs. */
let hangDispose = false;
/** The call ended its fill (`fillStarts().end`). */
let ended = false;
beforeEach(() => {
  sb = sandbox();
  addIdentity("acct", sb.env);
  // What the guard's page function reads of the document: no shadow roots, no other fields.
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("document", { querySelectorAll: () => inputs });
});
afterEach(() => {
  hangDispose = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as Record<string, unknown>).__turnoVaultFilled;
  sb.cleanup();
});

/** browser_login of site `shop` on a page of `inputs`; its result or error text, and whether it failed. */
async function login(
  page: Input[],
  o: {
    totp?: boolean;
    /** The site's extra fields: the input the model names for each, and its value in the vault. */
    extras?: Record<string, { input: Input; value: string }>;
    submit?: boolean;
    beforeFill?: (call: number) => void;
    /** A script of the agent runs while the values go in: the check after the fill sees it. */
    scriptDuringFill?: boolean;
  } = {},
) {
  inputs = page;
  submitted = false;
  pageArgs = [];
  waited = 0;
  live.clear();
  taken = 0;
  guarded.clear();
  ended = false;
  const extras = Object.entries(o.extras ?? {});
  const store = memorySecretStore();
  await vaultAdd(
    "acct",
    "shop",
    {
      urls: [LOGIN],
      username: USERNAME,
      password: PASSWORD,
      ...(o.totp ? { totp: TOTP } : {}),
      ...(extras.length ? { fields: Object.fromEntries(extras.map(([name, e]) => [name, e.value])) } : {}),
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
      guard: {
        mark: () => {},
        markFields: (held: never, fields: never) => guard.markFields(held, fields),
        keepNodes: (held: never, field: never, nodes: readonly object[]) => {
          for (const node of nodes) guarded.add(node);
          guard.keepNodes(held, field, nodes as never);
        },
      },
      store,
      // With a script of the agent, the first check, once the page is held, sees none; the one
      // after the fill does.
      fillStarts: () => {
        let checks = 0;
        return {
          scriptRan: () => o.scriptDuringFill === true && ++checks > 1,
          end: () => {
            ended = true;
          },
        };
      },
    },
  };
  try {
    const refs = Object.fromEntries(extras.map(([name, e]) => [name, e.input.ref]));
    const params = { site: "shop", ...(extras.length ? { fields: refs } : {}) };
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
  const pinPage = (pinValue = PIN) => {
    const user = account();
    const pass = password();
    const pin = new Input({ name: "pin", type: "password" });
    pin.ref = "e9";
    return { user, pass, pin, page: [user, pass, pin], extras: { pin: { input: pin, value: pinValue } } };
  };
  /** The page drops `gone` as `typed` is filled. */
  const dropOn = (typed: Input, page: Input[], gone: Input) => {
    typed.onFill = () => {
      if (page.includes(gone)) page.splice(page.indexOf(gone), 1);
    };
  };

  it("stops before the password goes into the PIN input the call filled, and submits nothing", async () => {
    const { user, pass, pin, page, extras } = pinPage();
    // The PIN is filled first; the page drops its password input as the username is typed.
    dropOn(user, page, pass);
    const { text, error } = await login(page, { extras, submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("the password field now holds a value this call already filled");
    expect(text).toContain("the filled fields were emptied; nothing was submitted");
    expect(submitted).toBe(false);
    // The PIN input never takes the password, and what the call filled is emptied.
    expect(pin.value).toBe("");
    expect(user.value).toBe("");
    expect(text).not.toContain(PIN);
    expect(text).not.toContain(PASSWORD);
    // The comparison is made outside the page: no value went into a page function.
    const sent = JSON.stringify(pageArgs) ?? "";
    for (const value of [PIN, USERNAME, PASSWORD]) expect(sent).not.toContain(value);
  });

  it("empties a secret extra field the stopped field's selector does not find", async () => {
    const { user, pass, pin, page, extras } = pinPage();
    // A second secret in a password input after the PIN: the password selector finds the PIN first.
    const key = new Input({ name: "key", type: "password" });
    key.ref = "e10";
    page.push(key);
    dropOn(user, page, pass);
    const { text, error } = await login(page, {
      extras: { ...extras, key: { input: key, value: KEY } },
      submit: true,
    });
    expect(error, text).toBe(true);
    expect(text).toContain("the password field now holds a value this call already filled");
    expect(submitted).toBe(false);
    expect(key.value).toBe("");
    expect(pin.value).toBe("");
  });

  it("fills a password input that holds the password already, with a PIN equal to it", async () => {
    // A second call on the same page: the input holds what it is about to receive, no other field's.
    const { pass, pin, page, extras } = pinPage(PASSWORD);
    pass.value = PASSWORD;
    const { text, error } = await login(page, { extras, submit: true });
    expect(error, text).toBe(false);
    expect(pass.value).toBe(PASSWORD);
    expect(pin.value).toBe(PASSWORD);
    expect(submitted).toBe(true);
  });

  it("fills the password input a re-render put in place of the old one", async () => {
    const { user, pass, pin, page, extras } = pinPage();
    const fresh = password();
    user.onFill = () => {
      if (page.includes(pass)) page.splice(page.indexOf(pass), 1, fresh);
    };
    const { text, error } = await login(page, { extras, submit: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the pin, username and password");
    expect(fresh.value).toBe(PASSWORD);
    expect(pin.value).toBe(PIN);
    expect(submitted).toBe(true);
  });

  it("names the field it could not empty, and does not say the filled fields were emptied", async () => {
    const { user, pass, pin, page, extras } = pinPage();
    dropOn(user, page, pass);
    const { text, error } = await login(page, {
      extras,
      submit: true,
      // Fill 3 empties the username: the page removed its input by then, so its selector finds none.
      beforeFill: (call) => {
        if (call === 3) page.splice(page.indexOf(user), 1);
      },
    });
    expect(error, text).toBe(true);
    expect(text).toContain("the password field now holds a value this call already filled");
    expect(text).toContain("the pin field was emptied, the username field could not be emptied; check the page");
    expect(text).not.toContain("the filled fields were emptied");
    expect(submitted).toBe(false);
    expect(pin.value).toBe("");
    for (const value of [PIN, USERNAME, PASSWORD]) expect(text).not.toContain(value);
  });

  it("names a field whose selector finds 2 inputs when it empties them, and empties the input it filled", async () => {
    const { user, pass, pin, page, extras } = pinPage();
    // As the username is typed, the page drops its password input and adds a second account
    // input before the first: the username's selector finds 2 inputs when it is emptied.
    user.onFill = () => {
      if (page.includes(pass)) page.splice(page.indexOf(pass), 1);
      page.unshift(account());
    };
    const { text, error } = await login(page, { extras, submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("the pin field was emptied, the username field could not be emptied; check the page");
    expect(text).not.toContain("the filled fields were emptied");
    expect(pin.value).toBe("");
    // Its node changed as it was filled, so nothing confirms it; the input it filled is emptied
    // through the node found before the fill, not left to the selector, which finds the new one.
    expect(user.value).toBe("");
  });

  it("waits for a removed field no longer than the fill alone did", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = account();
    const pass = password();
    const page = [user, pass];
    // The password input goes as the username is typed, and nothing takes its place.
    dropOn(user, page, pass);
    const { text, error } = await login(page, { submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("could not fill the password field");
    // The read before the fill and the fill wait 5 s in all, the fill's own timeout.
    expect(waited).toBe(5_000);
  });

  it("waits for a first field removed before its fill no longer than the fill alone did", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = account();
    const page = [user, password()];
    // The username input goes once it is found, before anything is filled.
    user.onEditableRead = () => page.splice(page.indexOf(user), 1);
    const { text, error } = await login(page, { submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("could not fill the username field");
    expect(waited).toBe(5_000);
  });
});

describe("browser_login when a script of the agent ran during the fill", () => {
  it("names the field it could not empty", async () => {
    const user = account();
    const pass = password();
    const { text, error } = await login([user, pass], {
      submit: true,
      // Fill 3 empties the username, and fails.
      beforeFill: (call) => {
        if (call === 3) throw new Error("locator.fill: Element is not attached to the DOM");
      },
      scriptDuringFill: true,
    });
    expect(error, text).toBe(true);
    expect(text).toContain("a script of the agent ran while it was filling");
    expect(text).toContain("The password field was emptied, the username field could not be emptied; check the page");
    expect(text).not.toContain("The filled fields were emptied");
    expect(pass.value).toBe("");
    expect(submitted).toBe(false);
    for (const value of [USERNAME, PASSWORD]) expect(text).not.toContain(value);
  });

  it("says the filled fields were emptied when it emptied every one", async () => {
    const user = account();
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    expect(text).toContain("The filled fields were emptied; nothing was submitted.");
    expect(user.value).toBe("");
    expect(pass.value).toBe("");
  });

  it("names the one-time code as such", async () => {
    const user = account();
    const pass = password();
    const code = new Input({ name: "token", autocomplete: "one-time-code", inputmode: "numeric" });
    const { text, error } = await login([user, pass, code], {
      totp: true,
      submit: true,
      // Fills 4 to 6 empty the username, the password and the code; the code's fails.
      beforeFill: (call) => {
        if (call === 6) throw new Error("locator.fill: Element is not attached to the DOM");
      },
      scriptDuringFill: true,
    });
    expect(error, text).toBe(true);
    expect(text).toContain(
      "The username and password fields were emptied, the one-time code field could not be emptied; check the page",
    );
  });

  it("says the filled fields were emptied on a PIN page whose inputs did not change", async () => {
    // A PIN in a password input before the password: the password goes into the next one.
    const user = account();
    const pin = new Input({ name: "pin", type: "password" });
    pin.ref = "e9";
    const pass = password();
    let typed: string | undefined;
    pass.onFill = () => {
      typed ??= pass.value;
    };
    const { text, error } = await login([user, pin, pass], {
      extras: { pin: { input: pin, value: PIN } },
      submit: true,
      scriptDuringFill: true,
    });
    expect(error, text).toBe(true);
    expect(typed).toBe(PASSWORD);
    expect(text).toContain("The filled fields were emptied; nothing was submitted.");
    expect([user.value, pin.value, pass.value]).toEqual(["", "", ""]);
  });

  it("empties the PIN input found among all inputs when the page added an input before it", async () => {
    const user = account();
    const pass = password();
    // Found by its name among all the inputs, not named by the model.
    const pin = new Input({ name: "pin", type: "tel" });
    const page = [user, pass, pin];
    // As the username is typed, the page adds an input before the others: the PIN's position moves.
    let added = false;
    user.onFill = () => {
      if (!added) page.unshift(new Input({ name: "remember", type: "checkbox" }));
      added = true;
    };
    const { text, error } = await login(page, {
      extras: { pin: { input: pin, value: PIN } },
      submit: true,
      scriptDuringFill: true,
    });
    expect(error, text).toBe(true);
    expect(text).toContain("The filled fields were emptied; nothing was submitted.");
    expect([user.value, pass.value, pin.value]).toEqual(["", "", ""]);
  });
});

describe("browser_login stops on a page that moved or replaced an input it filled", () => {
  /** A sign-in with a PIN in a tel input after the password, found by its name or named by ref. */
  const telPinPage = (byRef = false) => {
    const user = account();
    const pass = password();
    const pin = new Input({ name: "pin", type: "tel" });
    if (byRef) pin.ref = "e9";
    return { user, pass, pin, extras: { pin: { input: pin, value: PIN } } };
  };
  /** No value of the vault in the stop's text or in any page function's argument. */
  const noValue = (text: string) => {
    const sent = JSON.stringify(pageArgs) ?? "";
    for (const value of [USERNAME, PASSWORD, PIN]) {
      expect(text).not.toContain(value);
      expect(sent).not.toContain(value);
    }
  };

  it("empties the PIN input it filled when the page keeps the count of inputs and moves it", async () => {
    const { user, pass, pin, extras } = telPinPage();
    const remember = new Input({ name: "remember", type: "checkbox" });
    const page = [remember, user, pass, pin];
    // As the username is typed, the page drops the checkbox before the PIN and adds a tel input at
    // the end: as many inputs as when the PIN was found, and the PIN's position finds the new one.
    const added = new Input({ name: "phone", type: "tel" });
    added.value = "typed by the person";
    user.onFill = () => {
      if (page.includes(remember)) page.splice(page.indexOf(remember), 1);
      if (!page.includes(added)) page.push(added);
    };
    const { text, error } = await login(page, { extras, submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    expect(text).toContain("The filled fields were emptied; nothing was submitted.");
    // The PIN input itself was emptied, not the input now at its position.
    expect([user.value, pass.value, pin.value]).toEqual(["", "", ""]);
    expect(added.value).toBe("typed by the person");
    expect(submitted).toBe(false);
    noValue(text);
  });

  it.each([
    ["as the username is typed", "user"],
    ["as it is emptied", "pin"],
  ] as const)("names the PIN as not emptied when the page replaced its input %s", async (_, when) => {
    const { user, pass, pin, extras } = telPinPage();
    const page = [user, pass, pin];
    const fresh = new Input({ name: "pin", type: "tel" });
    const replace = () => {
      if (page.includes(pin)) page.splice(page.indexOf(pin), 1, fresh);
    };
    if (when === "user") user.onFill = replace;
    // A page that renders the input again once it is emptied.
    else
      pin.onFill = () => {
        if (pin.value === "") replace();
      };
    const { text, error } = await login(page, { extras, submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    expect(text).toContain(
      "The username and password fields were emptied, the pin field could not be emptied; check the page",
    );
    expect(text).not.toContain("The filled fields were emptied");
    expect(submitted).toBe(false);
    noValue(text);
  });

  it("names the PIN as not emptied when its input takes its value back", async () => {
    const { user, pass, pin, extras } = telPinPage();
    // A page that puts the PIN back each time its input is emptied.
    pin.onFill = () => {
      if (pin.value === "") pin.value = PIN;
    };
    const { text, error } = await login([user, pass, pin], { extras, submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    expect(text).toContain(
      "The username and password fields were emptied, the pin field could not be emptied; check the page",
    );
    expect(submitted).toBe(false);
    noValue(text);
  });

  it.each([
    ["found by its name", false],
    ["named by ref", true],
  ])("says the filled fields were emptied for a PIN %s on a page that did not change", async (_, byRef) => {
    const { user, pass, pin, extras } = telPinPage(byRef);
    const { text, error } = await login([user, pass, pin], { extras, submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    expect(text).toContain("The filled fields were emptied; nothing was submitted.");
    expect([user.value, pass.value, pin.value]).toEqual(["", "", ""]);
    noValue(text);
  });

  it("names the PIN as not emptied when the page replaced its input during its own fill, and empties the new one", async () => {
    const { user, pass, pin, extras } = telPinPage();
    const page = [user, pass, pin];
    // A re-render as the PIN is typed: a new input takes its place and its value.
    const fresh = new Input({ name: "pin", type: "tel" });
    pin.onFill = () => {
      if (pin.value && page.includes(pin)) {
        fresh.value = pin.value;
        page.splice(page.indexOf(pin), 1, fresh);
      }
    };
    const { text, error } = await login(page, { extras, submit: true, scriptDuringFill: true });
    expect(error, text).toBe(true);
    // The selector empties the new input, and that confirms nothing: it is not the node filled.
    expect(fresh.value).toBe("");
    expect(text).toContain(
      "The username and password fields were emptied, the pin field could not be emptied; check the page",
    );
    noValue(text);
  });

  it("waits no more than 2 s per step for a filled input that takes no input at the stop", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = account();
    const pass = password();
    const { text, error } = await login([user, pass], {
      submit: true,
      scriptDuringFill: true,
      // Fill 3 empties the username through its node: the page disabled it by then.
      beforeFill: (call) => {
        if (call === 3) user.setAttribute("disabled", "");
      },
    });
    expect(error, text).toBe(true);
    expect(text).toContain("The password field was emptied, the username field could not be emptied; check the page");
    // Its node's fill, then its selector's fill: 2 s each.
    expect(waited).toBe(4_000);
  });

  it.each([
    ["signs in", false],
    ["stops", true],
  ])(
    "ends its fill when it %s while a disposal hangs",
    async (_, stops) => {
      hangDispose = true;
      const { text, error } = await login([account(), password()], { submit: true, scriptDuringFill: stops });
      expect(error, text).toBe(stops);
      expect(ended).toBe(true);
    },
    2_000,
  );

  it.each([
    ["signs in", false],
    ["stops", true],
  ])(
    "disposes of every element handle it took when it %s, but the nodes it filled, which the guard keeps",
    async (_, stops) => {
      const { user, pass, pin, extras } = telPinPage();
      const { text, error } = await login([user, pass, pin], { extras, submit: true, scriptDuringFill: stops });
      expect(error, text).toBe(stops);
      // One for each secret input it filled, at least, and one more for each the guard keeps.
      expect(guarded.size).toBe(3);
      expect(taken).toBeGreaterThan(3);
      expect([...live].filter((h) => !guarded.has(h))).toEqual([]);
    },
  );
});

describe("browser_login on a second step that keeps the username input, locked", () => {
  /** A username input the model would find by its name, and one only its autocomplete names. */
  const usernames = {
    "a named": () => new Input({ name: "username", type: "text" }),
    "an autocomplete-only": account,
  };
  const cases = Object.entries(usernames).flatMap(([kind, make]) =>
    ["disabled", "readonly"].map((lock) => ({ kind, make, lock })),
  );

  it.each(cases)("skips $kind username input that is $lock and holds the username", async ({ make, lock }) => {
    const user = make();
    user.setAttribute(lock, "");
    user.value = USERNAME;
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(false);
    expect(pass.value).toBe(PASSWORD);
    expect(submitted).toBe(true);
    expect(user.value).toBe(USERNAME);
    // The result says the username was on the page already, not that it was filled.
    expect(text).toContain("Filled the password of");
    expect(text).toContain("Not filled: the username (already on the page, in a disabled or read-only field)");
    expect(text).not.toContain(USERNAME);
    // The value was read in Node: it went into no page function.
    expect(JSON.stringify(pageArgs) ?? "").not.toContain(USERNAME);
  });

  it("skips a locked username input that holds the username in another case, with spaces", async () => {
    const user = account();
    user.setAttribute("readonly", "");
    user.value = ` ${USERNAME.toUpperCase()} `;
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(false);
    expect(pass.value).toBe(PASSWORD);
    expect(submitted).toBe(true);
    expect(text).not.toContain(USERNAME.toUpperCase());
  });

  it("overwrites an editable username input prefilled with another username, as before", async () => {
    const user = account();
    user.value = "bob@example.com";
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the username and password");
    expect(user.value).toBe(USERNAME);
    expect(pass.value).toBe(PASSWORD);
    expect(submitted).toBe(true);
  });

  it("fills an editable username input prefilled with the username, and says it filled it", async () => {
    const user = account();
    user.value = USERNAME;
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the username and password");
    expect(text).not.toContain("Not filled: the username");
    expect(pass.value).toBe(PASSWORD);
  });

  it("fills the username as before when its isEditable read fails", async () => {
    const user = account();
    user.value = USERNAME;
    user.editableFails = true;
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the username and password");
    expect(user.value).toBe(USERNAME);
    expect(pass.value).toBe(PASSWORD);
    expect(submitted).toBe(true);
  });

  it("still fails on a disabled username input that holds nothing", async () => {
    const user = account();
    user.setAttribute("disabled", "");
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain("could not fill the username field: locator.fill: Timeout 5000ms exceeded.");
    expect(pass.value).toBe("");
    expect(submitted).toBe(false);
  });

  it("stops, filling nothing, on a locked username input that holds another username", async () => {
    const user = account();
    user.setAttribute("disabled", "");
    user.value = "bob@example.com";
    const pass = password();
    const { text, error } = await login([user, pass], { submit: true });
    expect(error, text).toBe(true);
    expect(text).toContain(
      'the username field is disabled or read-only and holds another username than the one stored for "shop"; nothing was filled',
    );
    expect(text).not.toContain("bob@example.com");
    expect(pass.value).toBe("");
    expect(submitted).toBe(false);
  });
});
