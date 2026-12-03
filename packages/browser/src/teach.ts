import type { BrowserContext, CDPSession, FileChooser, Page } from "patchright-core";
import type { IdentityRef } from "./engine.js";
import { type Fingerprint, redactFingerprint, seenInPage, urlPattern } from "./fingerprint.js";
import {
  type Flow,
  FlowError,
  type FlowStep,
  type FlowTarget,
  MAX_FLOW_STEPS,
  assertFlowName,
  flowPath,
  setPath,
  writeFlow,
} from "./flows.js";
import { existsSync } from "node:fs";
import type { SecretStore } from "turno-core/secrets";
import { Draft, type ElementInfo, type Slot, elementInfoInPage, locatorsOf, plainUrl } from "./recorder.js";
import type { Redactor } from "./redact.js";
import { fieldKind } from "./sensitive.js";
import { VaultValues, loginSubmits, originAllowed, vaultSite, vaultSummary, vaultValues } from "./vault.js";

/**
 * Teach mode: the person shows a flow once in the agent's Chrome window, and it is saved as a
 * normal flow (`flows.ts`) that `browser_replay` and `turno-browser replay` run again.
 *
 * What is recorded is the person's own input: clicks, typing, a choice in a list, a box checked,
 * the keys Enter, Escape and Tab, a file chosen for an upload, an address typed into the address
 * bar, and a move to another tab. It goes through the recorder's rules (`recorder.ts`): typed text
 * is a parameter, a sensitive field (a password, a one-time code, a card, a field named like one,
 * a vault value) never keeps its value, and a sign-in on a site of the vault is the step
 * `browser_login` with the site's name only. The vault's values are read once as teach mode
 * starts and held in memory only, so one typed by hand is known before `browser_login` fills it.
 *
 * How it listens, without the page seeing it: a script in an isolated world of its own
 * (`Page.createIsolatedWorld`, made again for each new top document when the protocol says it
 * committed), which shares the DOM with the page but none of its JavaScript, so the page's
 * scripts cannot see its listeners, its variables or its calls, and nothing is added to the DOM.
 * It reports through a protocol binding added to that world's context only (`Runtime.addBinding`
 * with its `executionContextId`), which the script takes off its global at once: the page's own
 * world never has such a function. `Runtime.enable` is never sent (a page can tell a session
 * that enabled it). Navigations come from the protocol (`Page.frameNavigated` and the entry's
 * transition type), not from the page. Only the top document of each tab is listened to: input
 * inside a frame is not recorded.
 */

/** The isolated world's name and its binding's. */
const WORLD = "turno-teach";
const BINDING = "__turnoTeach";

/** What the page reports about the element an input went to. */
interface Seen {
  seen: { role: string; name: string; label: string; landmark: string };
  info: ElementInfo;
  /** The CSS path of the form the element is in, empty when none. */
  form: string;
}

/** One report of the teach script. */
type Report = { url: string; at: number } & (
  | { kind: "click"; el: Seen }
  | { kind: "type"; el: Seen; value?: string; sensitive?: boolean; chars: number }
  | { kind: "select"; el: Seen; values: string[] }
  | { kind: "check"; el: Seen; checked: boolean }
  | { kind: "key"; key: string; el?: Seen }
);

/**
 * The teach script, in the isolated world of each top document. Runs in the page: it must stay
 * self-contained (the element readers come in as arguments).
 */
function teachPage(binding: string, seenOf: (el: Element) => Seen["seen"], infoOf: (el: Element) => ElementInfo): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const send = g[binding] as ((s: string) => void) | undefined;
  if (typeof send !== "function") return;
  delete g[binding];
  let on = true;
  g.__turnoTeachStop = () => {
    on = false;
  };
  // As `sensitive.ts` reads a name, word by word (`userPin`, `card_number`), and a little broader:
  // the value of such a field (an input, a text area or an editable element) never leaves the
  // page; only its length is reported.
  const SECRET_PART = /pass|pwd|otp|totp|2fa|mfa|cvv|cvc|csc|secret|token|ssn/;
  const CARD =
    /^(credit|debit)?(card|cc)(number|num|no|nr|exp|expiry|expiration|expdate|expirationdate|expmonth|expyear)$|^(credit|debit)card$/;
  const secretName = (name: string) => {
    const w = name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    for (let i = 0; i < w.length; i++) {
      const word = w[i]!;
      if (SECRET_PART.test(word) || /^pin\d*$/.test(word) || word === "onetime") return true;
      if (word === "one" && w[i + 1] === "time") return true;
      for (let n = 1; n <= 3 && i + n <= w.length; n++) if (CARD.test(w.slice(i, i + n).join(""))) return true;
    }
    return false;
  };
  const secret = (el: Element) =>
    (el.localName === "input" && ((el as HTMLInputElement).type || "").toLowerCase() === "password") ||
    /password|one-time-code|cc-/i.test(el.getAttribute("autocomplete") || "") ||
    secretName(el.getAttribute("name") || "") ||
    secretName(el.id || "");
  const NOT_TEXT = new Set([
    "checkbox",
    "radio",
    "submit",
    "button",
    "reset",
    "image",
    "file",
    "range",
    "color",
    "hidden",
  ]);
  const textish = (el: Element) =>
    (el.localName === "input" && !NOT_TEXT.has(((el as HTMLInputElement).type || "text").toLowerCase())) ||
    el.localName === "textarea" ||
    (el as HTMLElement).isContentEditable;
  const toggle = (el: Element) =>
    el.localName === "input" && ["checkbox", "radio"].includes(((el as HTMLInputElement).type || "").toLowerCase());
  const describe = (el: Element): Seen => {
    const form = (el as HTMLInputElement).form ?? el.closest("form");
    return { seen: seenOf(el), info: infoOf(el), form: form ? infoOf(form).css : "" };
  };
  const post = (m: Record<string, unknown>) => {
    if (!on) return;
    try {
      send(JSON.stringify({ ...m, url: location.href, at: Date.now() }));
    } catch {
      /* teach mode ended */
    }
  };
  const origin = (e: Event) => (e.composedPath()[0] ?? e.target) as Element;
  let typing: Element | null = null;
  const flush = () => {
    const el = typing;
    if (!el) return;
    typing = null;
    const value = (el as HTMLElement).isContentEditable ? el.textContent || "" : (el as HTMLInputElement).value || "";
    if (secret(el)) post({ kind: "type", el: describe(el), sensitive: true, chars: value.length });
    else post({ kind: "type", el: describe(el), value, chars: value.length });
  };
  const ACTIONABLE =
    "a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[onclick]";
  let forwarded: { el: Element; at: number } | null = null;
  // Enter in a form clicks its submit button (no pointer, `detail` 0): the key is the step.
  let enterAt = 0;
  const options = { capture: true, passive: true } as const;
  window.addEventListener(
    "input",
    (e) => {
      if (!e.isTrusted) return;
      const el = origin(e);
      if (!textish(el)) return;
      if (typing && typing !== el) flush();
      typing = el;
    },
    options,
  );
  window.addEventListener(
    "change",
    (e) => {
      if (!e.isTrusted) return;
      const el = origin(e);
      if (textish(el)) {
        if (typing === el) flush();
        return;
      }
      flush();
      if (el.localName === "select") {
        const s = el as HTMLSelectElement;
        post({
          kind: "select",
          el: describe(el),
          values: Array.from(s.selectedOptions).map((o) => o.label || o.value),
        });
      } else if (toggle(el)) post({ kind: "check", el: describe(el), checked: (el as HTMLInputElement).checked });
    },
    options,
  );
  window.addEventListener(
    "focusout",
    (e) => {
      if (e.isTrusted && typing === origin(e)) flush();
    },
    options,
  );
  window.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted || e.button !== 0) return;
      if (e.detail === 0 && Date.now() - enterAt < 200) return;
      const raw = origin(e);
      const el = (raw.closest?.(ACTIONABLE) as Element | null) ?? raw;
      // A label's click goes on to its control: that second click is the same input.
      if (forwarded && forwarded.el === el && Date.now() - forwarded.at < 300) return;
      const control = el.localName === "label" ? (el as HTMLLabelElement).control : null;
      if (control) forwarded = { el: control, at: Date.now() };
      const acted = control ?? el;
      // Into a field, a list or a box: what they get (typing, a choice, checked) is the step.
      if (textish(acted) || toggle(acted) || acted.localName === "select" || acted.localName === "option") return;
      flush();
      post({ kind: "click", el: describe(acted) });
    },
    options,
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted || e.isComposing || !["Enter", "Escape", "Tab"].includes(e.key)) return;
      const el = origin(e);
      // Enter in a text area or an editable element is a new line, part of the typing.
      if (e.key === "Enter" && (el.localName === "textarea" || (el as HTMLElement).isContentEditable)) return;
      flush();
      if (e.key === "Enter") enterAt = Date.now();
      const key = e.key === "Tab" && e.shiftKey ? "Shift+Tab" : e.key;
      post({ kind: "key", key, ...(el && el !== document.body ? { el: describe(el) } : {}) });
    },
    options,
  );
}

/** A step taught so far, with what the review can change. */
export interface TaughtStep {
  id: number;
  step: FlowStep;
  slots: Slot[];
  /** A value that must stay sensitive: the review cannot keep it. */
  locked?: boolean;
  /** The form a typing step's field is in (its CSS path), for a sign-in that replaces it. */
  form?: string;
  /** The tab and its document the step was made in, for a sign-in that replaces it. */
  place?: Place;
  /** A typing step into an input `browser_login` fills (a user name, a password, a code). */
  loginField?: boolean;
  /** A typing step's field (its CSS path), for a sign-in that takes it in. */
  field?: string;
  /** A submit the person made (a click on a button, Enter): a sign-in takes in no typing before it. */
  submit?: boolean;
  /** What the person sees of it: the tool, the element and a count of characters, never a value. */
  view: TaughtView;
}

export interface TaughtView {
  id: number;
  tool: string;
  target?: string;
  /** Characters typed, for a step that types. */
  chars?: number;
  /** The parameter it makes, and whether its value is kept. */
  param?: { name: string; sensitive: boolean; locked: boolean };
  /** For a key, a site or an address: what it is (the address without its query). */
  detail?: string;
}

/** What the review says about one step. */
export interface TaughtEdit {
  id: number;
  /** Drop the step. */
  remove?: boolean;
  /** A new name for the step's element (its description in the flow). */
  name?: string;
  /** For a step that types: a parameter (the default), a fixed value, or sensitive (no value kept). */
  value?: "param" | "fixed" | "sensitive";
}

/** A tab and which of its top documents (counted from 0 as teach mode starts). */
interface Place {
  page: Page;
  doc: number;
}

/** Sign-in on a site of the vault: the form it was typed into, and whether its submit is dropped. */
interface SignIn extends Place {
  form: string;
  /** browser_login submits (`loginSubmits`), so the person's own submit is not a step. */
  submits: boolean;
  /** The steps of the form, replaced by the one `browser_login`. */
  login: number;
  /** The fields (CSS paths) the sign-in took in: more typing into them is part of it. */
  fields: Set<string>;
  /** It took in a user name field (typed before the secret, or the first one after it). */
  user: boolean;
  /**
   * Clicks on buttons that submit nothing, made while the sign-in is open and `browser_login`
   * submits it: held until it is clear whether they were the sign-in (`settle`).
   */
  held: Held[];
}

/** A click held by an open sign-in. */
interface Held {
  step: FlowStep;
  view: Omit<TaughtView, "id" | "tool">;
  extra: StepExtra;
  /** It shows or hides the password: never a step of the flow. */
  toggle: boolean;
}

/** What a show-password toggle is named or labelled. */
const TOGGLE = /show|hide|reveal|password|visib/i;
/** Words of a button about the password that does more than show it. */
const NOT_TOGGLE = /forgot|reset|recover|change/i;
/** A cookie or consent banner's button, by its words or the banner it is in. */
const CONSENT = /cookie|consent|gdpr|onetrust|didomi|cookiebot/i;
/** A cookie or consent banner's button: by its name, its text, or the banner its CSS path is in. */
function consent(el: Seen): boolean {
  return CONSENT.test([el.seen.name, el.seen.label, el.seen.landmark, el.info.text, el.info.id, el.info.css].join(" "));
}

/** Roles that are no button that could submit: a switch, a box, a tab, an option. */
const NOT_SUBMIT_ROLES = new Set(["switch", "checkbox", "radio", "tab", "menuitemcheckbox", "menuitemradio", "option"]);

/** Extras of a taught step (`TeachSession.add`). */
interface StepExtra {
  /** A value that must stay sensitive: the review cannot keep it. */
  locked?: boolean;
  form?: string;
  /** What the panel calls the step, when not its tool (a box checked is a click). */
  shown?: string;
  place?: Place;
  loginField?: boolean;
  field?: string;
  submit?: boolean;
  /**
   * Made on the page and in the form of the open sign-in (a key, a box, a choice): it leaves the
   * sign-in open. Any other step ends it first (`settle`).
   */
  inside?: boolean;
  /** The id of the step to put it before (the sign-in's `browser_login`, which submits). */
  before?: number;
}

/** A field named only for a code (`code`, `verification-code`), which `secretField` leaves alone. */
const CODE_NAME = /^(code|otp|one-?time[-_]?(code|password)?|verification[-_]?code|verify[-_]?code)$/i;
/** A form or page for signing in or confirming one. */
const SIGN_IN = /log-?in|sign-?in|auth|verif|2fa|mfa|otp|two-?factor/i;

/**
 * A one-time code typed into a sign-in form that names its field only `code` (no autocomplete):
 * kept as a parameter with no value, as `secretField` does for the fields it knows.
 */
function oneTimeCode(info: ElementInfo, form: string, url: string): boolean {
  if (!form || !(CODE_NAME.test(info.name) || CODE_NAME.test(info.id))) return false;
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    /* none */
  }
  return SIGN_IN.test(form) || SIGN_IN.test(path);
}

/** A user name field as `browser_login` finds one (`login-tool.ts`): by autocomplete, type, name or id. */
const USER_NAME = /user|email|login/i;

/** True when `browser_login` would take this input for the user name. */
function userNameField(info: ElementInfo): boolean {
  return (
    info.tag === "input" &&
    (/(^|\s)(username|email)(\s|$)/i.test(info.autocomplete) ||
      info.type === "email" ||
      USER_NAME.test(info.name) ||
      USER_NAME.test(info.id) ||
      info.name.toLowerCase() === "identifier")
  );
}

/** A click that submits a form: a button (not of type button or reset), or an input of type submit or image. */
function submitLike(info: ElementInfo): boolean {
  // A button's type reads `submit` without the attribute; `button` (a show-password toggle) and
  // `reset` submit nothing.
  if (info.tag === "button") return !["button", "reset"].includes(info.type);
  return info.tag === "input" && ["submit", "image"].includes(info.type);
}

/** Transition types of a navigation the person made in the address bar (not a link or a form). */
const TYPED = new Set(["typed", "address_bar", "auto_bookmark", "generated", "keyword", "keyword_generated"]);

/** One teach session on a launched Chrome. */
export class TeachSession {
  private readonly steps: TaughtStep[] = [];
  private readonly sessions = new Map<Page, { cdp: CDPSession; world?: number }>();
  private nextId = 1;
  private lastPage: Page | undefined;
  private signIn: SignIn | undefined;
  /** The top documents each tab has had since teach mode started. */
  private readonly docs = new Map<Page, number>();
  private vault: VaultValues = VaultValues.none;
  private stopped = false;
  private readonly onPage = (page: Page) => void this.watchPage(page, true);
  private readonly unwatch: (() => void)[] = [];

  constructor(
    private readonly context: BrowserContext,
    private readonly identity: IdentityRef,
    private readonly redactor: Redactor,
    readonly name: string,
    /** A step was added, changed or dropped. */
    private readonly changed: () => void,
    /** The secret store the vault's values are read from (tests pass one); default: this machine's. */
    private readonly store?: SecretStore,
  ) {}

  /** Starts listening on every tab; with `url`, opens it in the current tab as the first step. */
  async start(url: string | undefined, page: Page | undefined): Promise<void> {
    // Before the first input: a vault value typed by hand must be known as one.
    this.vault = await vaultValues(this.identity.id, {
      env: this.identity.env,
      ...(this.store ? { store: this.store } : {}),
    }).catch(() => VaultValues.none);
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const first = page ?? pages[pages.length - 1] ?? (await this.context.newPage());
    if (url) {
      await first.goto(url, { waitUntil: "domcontentloaded" });
      // Without its query and fragment, as every address a flow keeps (they can carry tokens).
      const at = plainUrl(first.url()) ?? new URL(url).origin;
      this.add({ tool: "browser_navigate", args: { url: at } }, [], { detail: shortUrl(at) });
    }
    this.lastPage = first;
    await first.bringToFront().catch(() => {});
    this.context.on("page", this.onPage);
    for (const p of this.context.pages()) await this.watchPage(p, false);
  }

  get count(): number {
    return this.steps.length;
  }

  views(): TaughtView[] {
    return this.steps.map((s) => s.view);
  }

  /** Stops listening; the steps stay for the review. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.settle();
    this.stopped = true;
    // The vault's values are not held past the listening: the steps are made.
    this.vault = VaultValues.none;
    this.context.off("page", this.onPage);
    for (const off of this.unwatch.splice(0)) off();
    await Promise.all(
      [...this.sessions.values()].map(async (s) => {
        if (s.world !== undefined)
          await s.cdp
            .send("Runtime.evaluate", { contextId: s.world, expression: "globalThis.__turnoTeachStop?.()" })
            .catch(() => {});
        await s.cdp.send("Runtime.removeBinding", { name: BINDING }).catch(() => {});
        await s.cdp.detach().catch(() => {});
      }),
    );
    this.sessions.clear();
  }

  /** Saves the reviewed flow; `overwrite` replaces a flow of the same name. */
  save(
    edits: readonly TaughtEdit[],
    options: { description?: string; overwrite?: boolean } = {},
  ): { flow: Flow; file: string } {
    assertFlowName(this.name);
    if (!options.overwrite && existsSync(flowPath(this.identity.id, this.name, this.identity.env)))
      throw new FlowError(`flow "${this.name}" exists; pick another name`);
    const byId = new Map(edits.map((e) => [e.id, e]));
    const draft = new Draft(this.name, options.description);
    for (const taught of this.steps) {
      const edit = byId.get(taught.id);
      if (edit?.remove) continue;
      const step = structuredClone(taught.step);
      const name = edit?.name?.trim().slice(0, 120);
      const target = step.targets?.target;
      if (name && target) target.description = name;
      const slots: Slot[] = [];
      for (const slot of taught.slots) {
        // A value never kept (a sensitive field, a file) stays a parameter without one.
        const mode = slot.sensitive || slot.noDefault ? "param" : (edit?.value ?? "param");
        if (mode === "fixed") {
          setPath(step.args, slot.path, slot.value);
          continue;
        }
        slots.push({
          ...slot,
          sensitive: slot.sensitive || mode === "sensitive",
          ...(name ? { label: name, description: name } : {}),
        });
      }
      draft.add({ step, slots });
    }
    if (!draft.steps.length) throw new FlowError("the flow has no steps; nothing was saved");
    const flow = draft.flow(this.identity.id);
    const file = writeFlow(this.identity.id, flow, this.identity.env);
    return { flow, file };
  }

  /** Listens on a tab's top documents, this one and each later one. */
  private async watchPage(page: Page, opened: boolean): Promise<void> {
    if (this.stopped || this.sessions.has(page) || page.isClosed()) return;
    // A tab the person opened (not a popup of the page): the flow opens one too.
    if (opened && !(await page.opener().catch(() => null)))
      this.add({ tool: "browser_tabs", args: { action: "new" } }, [], {});
    try {
      const cdp = await this.context.newCDPSession(page);
      const entry: { cdp: CDPSession; world?: number } = { cdp };
      this.sessions.set(page, entry);
      cdp.on("Runtime.bindingCalled", (e: { name: string; payload: string; executionContextId: number }) => {
        if (e.name !== BINDING || e.executionContextId !== entry.world) return;
        try {
          this.report(page, JSON.parse(e.payload) as Report);
        } catch {
          /* not a report */
        }
      });
      cdp.on("Page.frameNavigated", (e: { frame: { id: string; parentId?: string; url: string } }) => {
        if (e.frame.parentId) return;
        this.newDocument(page);
        void this.listen(entry, e.frame.id);
        void this.navigated(page, cdp, e.frame.url);
      });
      // The agent's Chrome takes a page's file chooser for the agent (Playwright's interception), so
      // the person's click that opens one shows no dialog: the step is an upload whose file is a
      // parameter, given at replay.
      const chooser = (c: FileChooser) => {
        if (this.stopped) return;
        setTimeout(() => {
          this.toTab(page);
          this.add(
            {
              tool: "browser_file_upload",
              args: { paths: [""] },
              ...(plainUrl(page.url()) ? { url: plainUrl(page.url()) } : {}),
            },
            [
              {
                path: "paths.0",
                value: "",
                sensitive: false,
                noDefault: true,
                label: c.isMultiple() ? "files" : "file",
              },
            ],
            {},
            { locked: true },
          );
        }, 150);
      };
      page.on("filechooser", chooser);
      this.unwatch.push(() => page.off("filechooser", chooser));
      page.once("close", () => {
        this.sessions.delete(page);
        void cdp.detach().catch(() => {});
      });
      await cdp.send("Page.enable");
      const { frameTree } = await cdp.send("Page.getFrameTree");
      await this.listen(entry, frameTree.frame.id);
    } catch {
      /* a tab that closed meanwhile */
    }
  }

  /** The teach script in a new isolated world of the tab's top document. */
  private async listen(entry: { cdp: CDPSession; world?: number }, frameId: string): Promise<void> {
    if (this.stopped) return;
    try {
      const { executionContextId } = await entry.cdp.send("Page.createIsolatedWorld", { frameId, worldName: WORLD });
      await entry.cdp.send("Runtime.addBinding", { name: BINDING, executionContextId });
      entry.world = executionContextId;
      await entry.cdp.send("Runtime.evaluate", {
        contextId: executionContextId,
        expression: `(${teachPage.toString()})(${JSON.stringify(BINDING)}, ${seenInPage.toString()}, ${elementInfoInPage.toString()})`,
      });
    } catch {
      /* the document went away meanwhile; its successor gets its own */
    }
  }

  /** A tab's top frame committed a new document. */
  private newDocument(page: Page): void {
    if (this.signIn?.page === page) this.settle();
    this.docs.set(page, (this.docs.get(page) ?? 0) + 1);
  }

  private placeOf(page: Page): Place {
    return { page, doc: this.docs.get(page) ?? 0 };
  }

  /** A navigation of a tab's top document: a step when the person typed the address. */
  private async navigated(page: Page, cdp: CDPSession, url: string): Promise<void> {
    if (this.stopped) return;
    const history = await cdp.send("Page.getNavigationHistory").catch(() => undefined);
    const entry = history?.entries[history.currentIndex];
    if (!entry || !TYPED.has(entry.transitionType) || !/^https?:/.test(url)) return;
    const at = plainUrl(entry.url || url);
    if (!at) return;
    this.toTab(page);
    this.add(
      { tool: "browser_navigate", args: { url: at } },
      [],
      { detail: shortUrl(at) },
      { place: this.placeOf(page) },
    );
  }

  /** A move to another tab before an input there: a step that selects it. */
  private toTab(page: Page): void {
    if (page === this.lastPage) return;
    this.lastPage = page;
    const index = this.context.pages().indexOf(page);
    if (index >= 0)
      this.add({ tool: "browser_tabs", args: { action: "select", index } }, [], { detail: `${index + 1}` });
  }

  private report(page: Page, r: Report): void {
    if (this.stopped) return;
    this.toTab(page);
    const url = page.url();
    const place = this.placeOf(page);
    // A step in the open sign-in's page and form leaves it open; where browser_login submits, it
    // goes before that step, which would send the form first.
    const s = this.signIn;
    const inside = this.within(place, r);
    const here: StepExtra = {
      place,
      ...(inside ? { inside } : {}),
      ...(inside && s?.submits ? { before: s.login } : {}),
    };
    if (r.kind === "key") {
      // Enter on the sign-in (without a form, on one of its fields) is the person's submit.
      const onIt = !!r.el && (this.signIn?.form !== "" || this.signIn.fields.has(r.el.info.css));
      if (r.key === "Enter" && onIt && this.submitsSignIn(place, r.el?.form)) return;
      this.add(
        { tool: "browser_press_key", args: { key: r.key } },
        [],
        { detail: r.key },
        {
          ...here,
          ...(r.el ? { form: r.el.form } : {}),
          ...(r.key === "Enter" ? { submit: true } : {}),
        },
      );
      return;
    }
    const target = this.targetOf(r.el, url);
    const label = target.description;
    const plain = plainUrl(url);
    const at = plain ? { url: plain } : {};
    if (r.kind === "click") {
      const submit = submitLike(r.el.info);
      if (submit && this.submitsSignIn(place, r.el.form)) return;
      const words = [r.el.seen.name, r.el.seen.label, r.el.info.name, r.el.info.id, r.el.info.text].join(" ");
      const toggle = TOGGLE.test(words) && !NOT_TOGGLE.test(words);
      if (!submit && this.holds(place, r.el, toggle)) {
        this.signIn!.held.push({
          step: { tool: "browser_click", args: {}, targets: { target }, ...at },
          view: { target: label },
          extra: { place, form: r.el.form },
          toggle,
        });
        return;
      }
      this.add(
        { tool: "browser_click", args: {}, targets: { target }, ...at },
        [],
        { target: label },
        { ...here, form: r.el.form, ...(submit ? { submit } : {}) },
      );
      return;
    }
    if (r.kind === "check") {
      // A click, as the person did: browser_check is a capability an agent's server has off.
      this.add(
        { tool: "browser_click", args: {}, targets: { target }, ...at },
        [],
        { target: label },
        { ...here, shown: r.checked ? "browser_check" : "browser_uncheck", form: r.el.form },
      );
      return;
    }
    if (r.kind === "select") {
      this.add(
        { tool: "browser_select_option", args: { values: r.values }, targets: { target }, ...at },
        [],
        { target: label },
        { ...here, form: r.el.form },
      );
      return;
    }
    // Typing.
    const info = r.el.info;
    const form = r.el.form;
    const value = r.value ?? "";
    const kind = fieldKind(info);
    const input = info.tag === "input";
    // The secret browser_login fills, which starts a sign-in: a password or a one-time code input.
    const loginSecret = input && (kind === "password" || kind === "one-time code" || oneTimeCode(info, form, url));
    // A vault value typed by hand (the user name) keeps no value; it starts no sign-in.
    const vaultValue = value !== "" && this.vault.holds(value);
    const sensitive =
      r.sensitive === true ||
      kind !== undefined ||
      loginSecret ||
      vaultValue ||
      (value !== "" && this.redactor.covers(value));
    // More typing into a field a sign-in took in (the user name again) is part of it, and so is
    // the first user name field of its form typed after the secret.
    if (this.inSignIn(place, form)) {
      const s = this.signIn!;
      if (s.fields.has(info.css)) return;
      if (form && !s.user && input && !loginSecret && (userNameField(info) || vaultValue)) {
        s.fields.add(info.css);
        s.user = true;
        return;
      }
    }
    if (loginSecret && this.signInAt(place, url, form, info.css)) return;
    const slot: Slot = {
      path: "text",
      value: sensitive ? "" : value,
      sensitive,
      ...(label ? { label, description: label } : {}),
    };
    const loginField = input && (loginSecret || vaultValue || userNameField(info));
    this.add(
      { tool: "browser_type", args: { text: "" }, targets: { target }, ...at },
      [slot],
      { target: label, chars: r.chars },
      { ...here, locked: sensitive, form, field: info.css, ...(loginField ? { loginField } : {}) },
    );
  }

  /** True when typing into `form` at `place` goes into the vault sign-in taught there. */
  private inSignIn(place: Place, form: string): boolean {
    const s = this.signIn;
    return !!s && s.page === place.page && s.doc === place.doc && s.form === form;
  }

  /**
   * A password or a one-time code typed on a page of a vault site: the form's typing into the
   * fields browser_login fills becomes `browser_login` with the site's name. True when it did.
   */
  private signInAt(place: Place, url: string, form: string, field: string): boolean {
    const summary = vaultSummary(this.identity.id, this.identity.env);
    const site = summary?.sites
      .map((s) => vaultSite(this.identity.id, s, this.identity.env)?.site)
      .find((s) => s && originAllowed(s, url));
    if (!site || !summary) return false;
    if (this.inSignIn(place, form)) {
      this.signIn!.fields.add(field);
      return true;
    }
    // The typing into the same form's fields that browser_login fills (the user name), in this
    // document, goes into the sign-in, across a box checked or a key (Tab, Escape). It stops at
    // a submit (a click on a button, or Enter in this form): what came before it was sent
    // already, as the first page of a sign-in in two steps. Without a form to tell fields
    // apart, only the typing right before it does, across keys alone.
    const fields = new Set([field]);
    let user = false;
    for (let i = this.steps.length - 1; i >= 0; i--) {
      const s = this.steps[i]!;
      if (s.place?.page !== place.page) continue;
      if (s.place.doc !== place.doc) break;
      if (s.submit && (s.step.tool === "browser_click" || s.form === form)) break;
      if (s.step.tool === "browser_type" && s.form === form && s.loginField) {
        this.steps.splice(i, 1);
        if (s.field) fields.add(s.field);
        user = true;
        continue;
      }
      if (!form && s.step.tool !== "browser_press_key") break;
    }
    const login = this.add({ tool: "browser_login", args: { site: site.site } }, [], { detail: site.site });
    this.signIn = {
      ...place,
      form,
      submits: loginSubmits(this.identity.id, this.identity.env),
      login,
      fields,
      user,
      held: [],
    };
    return true;
  }

  /**
   * A click on a button that submits nothing (no type submit), made on the page of an open
   * sign-in that `browser_login` submits: a show-password toggle, or the sign-in itself when the
   * page signs in from script. A switch, a box, a tab or a cookie banner's button is never one.
   */
  private holds(place: Place, el: Seen, toggle: boolean): boolean {
    const s = this.signIn;
    if (!s || !s.submits || s.page !== place.page || s.doc !== place.doc) return false;
    if (el.info.tag !== "button" && el.seen.role !== "button") return false;
    if (NOT_SUBMIT_ROLES.has(el.seen.role) || consent(el)) return false;
    // Without a form, a second such button (an app's own, after a sign-in from script) ends the
    // sign-in instead.
    return toggle || !!s.form || !s.held.some((h) => !h.toggle);
  }

  /**
   * True when a step of `r` at `place` leaves the open sign-in open: on its page and document, a
   * box checked, a choice, Tab or Enter, or a cookie banner's button. With a form, any other
   * click or typing in it does too; without one, only keys and typing on its fields do. A link,
   * Escape, and anything else end it.
   */
  private within(place: Place, r: Report): boolean {
    const s = this.signIn;
    if (!s || s.page !== place.page || s.doc !== place.doc) return false;
    if (r.kind === "key") {
      // Escape on one of its fields (closing a suggestion list) leaves it open; elsewhere it ends it.
      if (r.key === "Escape") return !!r.el && s.fields.has(r.el.info.css);
      if (!r.el) return s.form !== "";
      return s.form ? r.el.form === s.form : s.fields.has(r.el.info.css);
    }
    if (r.kind === "click") {
      if (r.el.info.tag === "a" || r.el.seen.role === "link") return false;
      if (consent(r.el)) return true;
      return !!s.form && r.el.form === s.form;
    }
    if (r.kind === "check" || r.kind === "select") return s.form ? r.el.form === s.form : true;
    return s.form ? r.el.form === s.form : s.fields.has(r.el.info.css);
  }

  /**
   * Ends a sign-in that holds clicks, when something else happens (another step, a new document,
   * the end of teach mode): the held clicks are the person's way of signing in, so they stay steps
   * after `browser_login` (whose Enter may not submit a page that signs in from script), but a
   * show-password toggle does not.
   */
  private settle(): void {
    const s = this.signIn;
    if (!s) return;
    this.signIn = undefined;
    const kept = s.held.filter((h) => !h.toggle);
    const last = kept.pop();
    this.keepHeld(s, kept);
    if (last) this.add(last.step, [], last.view, { ...last.extra, inside: true });
  }

  /** Held clicks that were not the sign-in, as steps before its `browser_login`. */
  private keepHeld(s: SignIn, held: readonly Held[]): void {
    for (const h of held) this.add(h.step, [], h.view, { ...h.extra, inside: true, before: s.login });
  }

  /**
   * The person's submit of the sign-in's form ends it. True when `browser_login` submits it
   * itself, so the submit is not a step; otherwise it stays one, so the flow still signs in.
   */
  private submitsSignIn(place: Place, form: string | undefined): boolean {
    const s = this.signIn;
    if (!s || form === undefined || !this.inSignIn(place, form)) return false;
    this.signIn = undefined;
    // The clicks held before it were not the sign-in: they stay steps before it, but a
    // show-password toggle.
    this.keepHeld(
      s,
      s.held.filter((h) => !h.toggle),
    );
    return s.submits;
  }

  /** The element as a flow target: role and name, text and CSS path, and its fingerprint. */
  private targetOf(el: Seen, url: string): FlowTarget {
    const fp: Fingerprint = {
      role: el.seen.role,
      name: el.seen.name,
      ...(el.seen.label ? { label: el.seen.label } : {}),
      ...(el.seen.landmark ? { landmark: el.seen.landmark } : {}),
      url: urlPattern(url),
    };
    // Neither the server's redacted values nor the vault's (a signed-in user's name on a button).
    const shows = (text: string) => this.redactor.covers(text) || this.vault.shows(text);
    const fingerprint = redactFingerprint(redactFingerprint(fp, this.redactor), this.vault);
    const locators = locatorsOf(el.seen.role, el.seen.name, el.info).filter((l) => !shows(l.selector));
    const named = el.info.name && !shows(el.info.name) ? el.info.name : undefined;
    const description = fingerprint.name || fingerprint.label || named || undefined;
    return { ...(description ? { description } : {}), locators, fingerprint };
  }

  private add(step: FlowStep, slots: Slot[], view: Omit<TaughtView, "id" | "tool">, extra: StepExtra = {}): number {
    // A step outside the open sign-in ends it first, so what it held comes before this step.
    if (!extra.inside) this.settle();
    if (this.steps.length >= MAX_FLOW_STEPS) return 0;
    const id = this.nextId++;
    const slot = slots[0];
    const { shown, locked = false, inside: _inside, before, ...kept } = extra;
    const entry: TaughtStep = {
      id,
      step,
      slots,
      ...(locked ? { locked } : {}),
      ...kept,
      view: {
        id,
        tool: shown ?? step.tool,
        ...view,
        ...(slot ? { param: { name: slot.label ?? "text", sensitive: slot.sensitive, locked } } : {}),
      },
    };
    const index = before === undefined ? -1 : this.steps.findIndex((t) => t.id === before);
    if (index >= 0) this.steps.splice(index, 0, entry);
    else this.steps.push(entry);
    this.changed();
    return id;
  }
}

/** An address as the panel shows it: origin and path, never the query. */
function shortUrl(url: string): string {
  return plainUrl(url) ?? url;
}
