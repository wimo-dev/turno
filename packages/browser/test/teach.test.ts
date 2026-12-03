import { readFileSync } from "node:fs";
import type { BrowserContext, Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Flow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import type { ElementInfo } from "../src/recorder.js";
import { Redactor } from "../src/redact.js";
import { writeIdentitySettings } from "../src/settings.js";
import { TeachSession } from "../src/teach.js";
import { vaultAdd } from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * How teach mode turns the person's input into flow steps, without a browser: the reports the
 * page's script sends are handed to the session as they would arrive over the protocol.
 */

const LOGIN = "https://shop.example/login";
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("teach", sb.env);
});
afterEach(() => sb.cleanup());

interface Field {
  name?: string;
  id?: string;
  type?: string;
  autocomplete?: string;
  tag?: string;
  role?: string;
  label?: string;
}

function seen(f: Field, form: string) {
  const info: ElementInfo = {
    tag: f.tag ?? "input",
    // A button without a type attribute reads `submit`, as the page reports it.
    type: f.type ?? (f.tag === "button" ? "submit" : "text"),
    autocomplete: f.autocomplete ?? "",
    name: f.name ?? "",
    id: f.id ?? "",
    text: "",
    css: f.id ? `#${f.id}` : `input[name="${f.name}"]`,
  };
  return { seen: { role: f.role ?? "textbox", name: f.label ?? f.name ?? "", label: "", landmark: "" }, info, form };
}

/** A teach session on a stand-in tab, and what the person does in it. */
async function teach(url = LOGIN, store = memorySecretStore()) {
  let at = url;
  const page = {
    url: () => at,
    isClosed: () => false,
    bringToFront: async () => {},
    opener: async () => null,
  } as unknown as Page;
  const context = {
    pages: () => [page],
    on: () => {},
    off: () => {},
    newCDPSession: async () => {
      throw new Error("no protocol here");
    },
  } as unknown as BrowserContext;
  const session = new TeachSession(context, { id: "teach", env: sb.env }, new Redactor(), "taught", () => {}, store);
  await session.start(undefined, page);
  const inner = session as unknown as { report(p: Page, r: unknown): void; newDocument(p: Page): void };
  const report = (r: Record<string, unknown>) => inner.report(page, { url: at, at: Date.now(), ...r });
  return {
    session,
    type: (f: Field, value: string, form = "#login", sensitive = false) =>
      report({
        kind: "type",
        el: seen(f, form),
        chars: value.length,
        ...(sensitive ? { sensitive: true } : { value }),
      }),
    click: (f: Field, form = "#login") => report({ kind: "click", el: seen(f, form) }),
    check: (f: Field, form = "#login") => report({ kind: "check", el: seen(f, form), checked: true }),
    key: (key: string, form = "#login", on: Field = { name: "x" }) => report({ kind: "key", key, el: seen(on, form) }),
    /** The tab moves to another document at `next`. */
    go: (next: string) => {
      at = next;
      inner.newDocument(page);
    },
    save: (): { flow: Flow; text: string } => {
      const { flow, file } = session.save([]);
      return { flow, text: readFileSync(file, "utf8") };
    },
  };
}

async function withVault(store = memorySecretStore()) {
  await vaultAdd("teach", "shop", { urls: [LOGIN], username: USERNAME, password: PASSWORD }, { env: sb.env, store });
  return store;
}

const SUBMIT: Field = { tag: "button", type: "submit", role: "button", label: "Sign in", id: "go" };

describe("what a taught flow keeps of a value", () => {
  it("keeps no value for a card number field known only by its name", async () => {
    const t = await teach("https://shop.example/pay");
    t.type({ name: "cardnumber" }, "4242424242424242", "#pay");
    t.type({ name: "card_holder" }, "Ada Lovelace", "#pay");
    const { flow, text } = t.save();
    expect(flow.params.map((p) => [p.sensitive, p.default])).toEqual([
      [true, undefined],
      [false, "Ada Lovelace"],
    ]);
    expect(text).not.toContain("4242");
  });

  it("keeps no value for a password field or a vault value, before any browser_login", async () => {
    const store = await withVault();
    // Not on the vault site's origin: the values stay steps, with no value kept.
    const t = await teach("https://other.example/form", store);
    t.type({ name: "pw", type: "password" }, "", "#f", true);
    t.type({ name: "note" }, PASSWORD, "#f");
    t.type({ name: "who" }, USERNAME, "#f");
    t.type({ name: "city" }, "Lima", "#f");
    const { flow, text } = t.save();
    expect(flow.params.map((p) => [p.sensitive, p.default])).toEqual([
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [false, "Lima"],
    ]);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(USERNAME);
  });

  it("treats a field named only `code` in a sign-in form as a one-time code, and not elsewhere", async () => {
    const t = await teach("https://shop.example/account");
    t.type({ name: "code" }, "123456", "form#login-form");
    t.type({ name: "code" }, "SPRING", "form#coupon");
    t.type({ name: "promo_code" }, "SUMMER", "form#login-form");
    const { flow } = t.save();
    expect(flow.params.map((p) => [p.sensitive, p.default])).toEqual([
      [true, undefined],
      [false, "SPRING"],
      [false, "SUMMER"],
    ]);
  });
});

describe("a sign-in on a site of the vault", () => {
  it("starts only at a password or one-time code input, not at other values on the site", async () => {
    const t = await teach(`${LOGIN.replace("/login", "/checkout")}`, await withVault());
    // A checkout that asks for the account's email, a support text with the password in it.
    t.type({ name: "email", type: "email" }, ` ${USERNAME.toUpperCase()} `, "#checkout");
    t.type({ name: "address" }, "1 Main St", "#checkout");
    t.type({ name: "message", tag: "textarea" }, `my password is ${PASSWORD}`, "#support");
    t.type({ name: "note" }, `write to ${USERNAME}`, "#checkout");
    t.click({ tag: "button", type: "submit", role: "button", label: "Place order", id: "order" }, "#checkout");
    const { flow, text } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_type",
      "browser_type",
      "browser_type",
      "browser_type",
      "browser_click",
    ]);
    // The user name counts as the whole value only; the password also inside other text.
    expect(flow.params.map((p) => [p.sensitive, p.default])).toEqual([
      [true, undefined],
      [false, "1 Main St"],
      [true, undefined],
      [false, `write to ${USERNAME}`],
    ]);
    expect(text).not.toContain(PASSWORD);
  });

  it("keeps no vault value in what a step keeps of its element", async () => {
    const t = await teach("https://shop.example/home", await withVault());
    t.click({ tag: "a", role: "link", label: `Account ${USERNAME}`, name: USERNAME });
    // The page may show it in another case.
    t.click({ tag: "a", role: "link", label: `Account ${USERNAME.toUpperCase()}`, id: "acct" });
    const { flow, text } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_click", "browser_click"]);
    expect(text.toLowerCase()).not.toContain(USERNAME);
  });

  it("is one browser_login step, with the form's typing folded in across other steps", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    // A field browser_login does not fill stays a step of its own.
    t.type({ name: "company" }, "Acme");
    t.check({ name: "remember", type: "checkbox", role: "checkbox" });
    t.key("Tab");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    // The user name typed again after the password is part of the sign-in too.
    t.type({ name: "user" }, "ada2");
    t.click(SUBMIT);
    const { flow, text } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_type",
      "browser_click",
      "browser_press_key",
      "browser_login",
    ]);
    expect(flow.steps[3]!.args).toEqual({ site: "shop" });
    expect(flow.params.map((p) => p.default)).toEqual(["Acme"]);
    expect(text).not.toMatch(/"ada2?"/);
  });

  it("takes in no typing before a submit on the same page (a sign-in that asks the user name first)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.click({ tag: "button", role: "button", label: "Next", id: "next" });
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_type", "browser_click", "browser_login"]);
    expect(flow.params.map((p) => p.default)).toEqual(["ada"]);
  });

  it("goes on across a button that submits nothing (a show-password toggle)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.click({ tag: "button", type: "button", role: "button", label: "Show password", id: "eye" });
    t.click(SUBMIT);
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_login"]);
  });

  it("keeps the click of a page that signs in from script, with a form or without one", async () => {
    for (const form of ["#login", ""]) {
      const t = await teach(LOGIN, await withVault());
      t.type({ name: "user" }, "ada", form);
      t.type({ name: "pw", type: "password" }, "", form, true);
      t.click({ tag: "button", type: "button", role: "button", label: "Log in", id: "js-login" }, form);
      t.go("https://shop.example/home");
      const { flow } = t.session.save([], { overwrite: true });
      expect(flow.steps.map((s) => s.tool)).toEqual(["browser_login", "browser_click"]);
      expect(flow.steps[1]!.targets?.target?.description).toBe("Log in");
    }
  });

  it("keeps a remember-me switch and a cookie banner's button before the sign-in, and drops the person's submit", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.click({ tag: "button", type: "button", role: "switch", label: "Remember me", id: "remember" });
    t.click({ tag: "button", type: "button", role: "button", label: "Accept all cookies", id: "ok" }, "");
    t.click(SUBMIT);
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_click", "browser_click", "browser_login"]);
    expect(flow.steps.map((s) => s.targets?.target?.description)).toEqual([
      "Remember me",
      "Accept all cookies",
      undefined,
    ]);
  });

  it("keeps the sign-in open across a box checked or a key after a show-password toggle", async () => {
    const eye: Field = { tag: "button", type: "button", role: "button", label: "Show password", id: "eye" };
    // R12: the box is checked before the sign-in, whose submit is dropped.
    const checked = await teach(LOGIN, await withVault());
    checked.type({ name: "user" }, "ada");
    checked.type({ name: "pw", type: "password" }, "", "#login", true);
    checked.click(eye);
    checked.check({ name: "remember", type: "checkbox", role: "checkbox" });
    checked.click(SUBMIT);
    expect(checked.session.save([], { overwrite: true }).flow.steps.map((s) => s.tool)).toEqual([
      "browser_click",
      "browser_login",
    ]);
    // R13: Tab goes before it.
    const tabbed = await teach(LOGIN, await withVault());
    tabbed.type({ name: "user" }, "ada");
    tabbed.type({ name: "pw", type: "password" }, "", "#login", true);
    tabbed.click(eye);
    tabbed.key("Tab");
    tabbed.click(SUBMIT);
    expect(tabbed.session.save([], { overwrite: true }).flow.steps.map((s) => s.tool)).toEqual([
      "browser_press_key",
      "browser_login",
    ]);
  });

  it("keeps a button about the password that is no toggle, and one that only agrees to terms", async () => {
    // R14: the person went on to reset the password; the page changed.
    const forgot = await teach(LOGIN, await withVault());
    forgot.type({ name: "pw", type: "password" }, "", "#login", true);
    forgot.click({ tag: "button", type: "button", role: "button", label: "Forgot password?", id: "forgot" });
    forgot.go(`${LOGIN}/reset`);
    const steps = forgot.session.save([], { overwrite: true }).flow.steps;
    expect(steps.map((s) => s.tool)).toEqual(["browser_login", "browser_click"]);
    expect(steps[1]!.targets?.target?.description).toBe("Forgot password?");
    // Not a cookie banner: held, then kept before the sign-in when the person submits.
    const terms = await teach(LOGIN, await withVault());
    terms.type({ name: "pw", type: "password" }, "", "#login", true);
    terms.click({ tag: "button", type: "button", role: "button", label: "I agree to the terms", id: "terms" });
    terms.click(SUBMIT);
    const kept = terms.session.save([], { overwrite: true }).flow.steps;
    expect(kept.map((s) => s.targets?.target?.description ?? s.tool)).toEqual([
      "I agree to the terms",
      "browser_login",
    ]);
  });

  it("ends a sign-in without a form at the app's first step (R17)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada", "");
    t.type({ name: "pw", type: "password" }, "", "", true);
    t.click({ tag: "div", role: "button", label: "Sign in", id: "go-in" }, "");
    t.click({ tag: "button", type: "button", role: "button", label: "Orders", id: "orders" }, "");
    t.type({ name: "q", type: "search" }, "boots", "");
    t.click({ tag: "button", type: "button", role: "button", label: "Filter", id: "filter" }, "");
    t.click({ tag: "button", type: "button", role: "button", label: "Export", id: "export" }, "");
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.targets?.target?.description ?? s.tool)).toEqual([
      "browser_login",
      "Sign in",
      "Orders",
      "q",
      "Filter",
      "Export",
    ]);
  });

  it("takes in the user name typed first after the password (R18)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.type({ name: "user" }, "ada");
    t.click(SUBMIT);
    const { flow, text } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_login"]);
    expect(text).not.toContain('"ada"');
  });

  it("keeps the sign-in open at Escape on its own fields (R19)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.key("Escape", "#login", { name: "pw", type: "password" });
    t.click(SUBMIT);
    expect(t.save().flow.steps.map((s) => s.tool)).toEqual(["browser_press_key", "browser_login"]);
  });

  it("holds every button of a sign-in with a form until it ends (R22)", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.click({ tag: "button", type: "button", role: "button", label: "Remember me", id: "remember-btn" });
    t.click({ tag: "button", type: "button", role: "button", label: "Log in", id: "js-login" });
    t.go("https://shop.example/home");
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.targets?.target?.description ?? s.tool)).toEqual([
      "Remember me",
      "browser_login",
      "Log in",
    ]);
  });

  it("ends the sign-in at Escape elsewhere and at a link, which stay after it (R19, R20)", async () => {
    const escaped = await teach(LOGIN, await withVault());
    escaped.type({ name: "pw", type: "password" }, "", "#login", true);
    escaped.key("Escape");
    expect(escaped.session.save([], { overwrite: true }).flow.steps.map((s) => s.tool)).toEqual([
      "browser_login",
      "browser_press_key",
    ]);
    const linked = await teach(LOGIN, await withVault());
    linked.type({ name: "pw", type: "password" }, "", "#login", true);
    linked.click({ tag: "a", role: "link", label: "Forgot password?", id: "forgot-link" });
    const steps = linked.session.save([], { overwrite: true }).flow.steps;
    expect(steps.map((s) => s.targets?.target?.description ?? s.tool)).toEqual(["browser_login", "Forgot password?"]);
  });

  it("takes in later typing only into the fields it took in", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, "ada");
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.type({ name: "user" }, "ada2");
    t.type({ name: "user_search" }, "boots");
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_type", "browser_login"]);
    expect(flow.params.map((p) => p.default)).toEqual(["boots"]);
  });

  it("leaves the typing of an earlier page, and of another form, as their own steps", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "search" }, "shoes", "#search");
    t.type({ name: "user" }, "ada");
    t.click({ tag: "button", role: "button", label: "Next", id: "next" });
    t.go(`${LOGIN}/password`);
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    const { flow } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_type", "browser_type", "browser_click", "browser_login"]);
    expect(flow.params.map((p) => p.default)).toEqual(["shoes", "ada"]);
  });

  it("starts with the vault's user name typed by hand, as the person's own first step", async () => {
    const t = await teach(LOGIN, await withVault());
    t.type({ name: "user" }, USERNAME);
    t.type({ name: "pw", type: "password" }, "", "#login", true);
    t.key("Enter");
    const { flow, text } = t.save();
    expect(flow.steps.map((s) => s.tool)).toEqual(["browser_login"]);
    expect(text).not.toContain(USERNAME);
  });

  it("drops the person's submit when browser_login submits, and keeps it when the policy says it does not", async () => {
    const submitted = await teach(LOGIN, await withVault());
    submitted.type({ name: "pw", type: "password" }, "", "#login", true);
    submitted.click(SUBMIT);
    expect(submitted.save().flow.steps.map((s) => s.tool)).toEqual(["browser_login"]);

    writeIdentitySettings("teach", { policy: { autoSubmit: false } }, sb.env);
    const kept = await teach(LOGIN, memorySecretStore());
    kept.type({ name: "pw", type: "password" }, "", "#login", true);
    kept.key("Enter");
    // The submit ended that sign-in: a password asked again on the same page is a new one.
    kept.type({ name: "pw", type: "password" }, "", "#login", true);
    kept.click(SUBMIT);
    const { flow } = kept.session.save([], { overwrite: true });
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_login",
      "browser_press_key",
      "browser_login",
      "browser_click",
    ]);
  });
});
