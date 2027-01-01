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
import {
  Draft,
  type ElementInfo,
  type Slot,
  elementInfoInPage,
  locatorsOf,
  plainUrl,
  savedPageUrl,
} from "./recorder.js";
import type { Redactor } from "./redact.js";
import { LOGIN_SELECTORS, type LoginField } from "./login-tool.js";
import { type PasskeyOp, type PasskeyProbe, type PasskeyReport, createPasskeyProbe, passkeyKind } from "./passkey.js";
import { SENSITIVE_MARK, fieldKind } from "./sensitive.js";
import { readIdentitySettings } from "./settings.js";
import { VaultValues, type VaultSite, originAllowed, vaultSite, vaultSummary, vaultValues } from "./vault.js";

/**
 * Teach mode: the person shows a flow once in the agent's Chrome window, and it is saved as a
 * normal flow (`flows.ts`) that `browser_replay` and `turno-browser replay` run again.
 *
 * What is recorded is the person's own input: clicks with the main button, typing, a choice in a
 * list, a box checked, the keys Enter, Escape and Tab, a file chosen for an upload, an address
 * typed into the address bar, and a move to another tab. It goes through the recorder's rules
 * (`recorder.ts`): typed text is a parameter, a sensitive field (a password, a one-time code, a
 * card, a field named like one, a vault value) never keeps its value, and a sign-in on a site of
 * the vault is the step `browser_login` with the site's name and `method: "password"`. The
 * vault's values are read once as teach mode starts and held in memory only, so one typed by hand
 * is known before `browser_login` fills it.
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
 * inside a frame is not recorded. A click with another button (a middle click that opens a link
 * in a new tab) is not recorded either.
 *
 * A passkey sign-in on a vault site that holds passkeys is the exception that needs the page's own
 * world: on the frames of those sites' origins only, the passkey probe (`passkey.ts`) wraps the
 * credentials methods while teach mode runs, and a passkey request that succeeds there becomes
 * the step `browser_login` with the site's name and `method: "passkey"`. The click before it is
 * folded in only when it plausibly started the request (`startedBy`). A passkey created there (a
 * registration, done once) is no step, and its click stays one. A page of those origins can see
 * the wrapper while teach mode runs. Under a policy whose `passkey.userVerification` is `person`,
 * replay refuses the passkey method, so teach mode does not wrap anything and keeps the click.
 */

/** How long after a click a passkey request it started can begin: the page fetches a challenge first. */
const PASSKEY_CLICK_WINDOW_MS = 3000;

/** How a passkey request started, as teach mode saw it. */
interface PasskeyStart {
  /** When its start reached teach mode (ms since the epoch). */
  at: number;
  /** It came from the tab's top document, the only one whose clicks teach mode records. */
  top: boolean;
  /** `passkeyKind` of the call: only a `modal` one answers a click; `conditional` is autofill. */
  kind: "modal" | "conditional" | "none";
}

/**
 * Whether a passkey sign-in that settled was plausibly started by the click taught just before
 * it, made at `clickAt` in the same document: a modal `get` from the top document that started
 * within `PASSKEY_CLICK_WINDOW_MS` after the click. A registration never folds its click in, and
 * neither does autofill, a request from a frame (whose clicks are not recorded), or one the page
 * started on its own long after.
 */
function startedBy(op: PasskeyOp, start: PasskeyStart, clickAt: number | undefined): boolean {
  if (op !== "get" || !start.top || start.kind !== "modal" || clickAt === undefined) return false;
  const after = start.at - clickAt;
  return after >= 0 && after <= PASSKEY_CLICK_WINDOW_MS;
}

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
  | {
      kind: "type";
      el: Seen;
      value?: string;
      sensitive?: boolean;
      chars: number;
      /** For an input: the fields `browser_login` would fill as it was typed, by CSS path. */
      fills?: Partial<Record<LoginField, string>>;
    }
  | { kind: "select"; el: Seen; values: string[] }
  | { kind: "check"; el: Seen; checked: boolean }
  | { kind: "key"; key: string; el?: Seen }
);

/**
 * The teach script, in the isolated world of each top document. Runs in the page: it must stay
 * self-contained (the element readers come in as arguments).
 */
function teachPage(
  binding: string,
  seenOf: (el: Element) => Seen["seen"],
  infoOf: (el: Element) => ElementInfo,
  /** Where `browser_login` looks for each field (`LOGIN_SELECTORS`). */
  selectors: Record<string, string>,
  /** What a typed secret reads where the page shows it (`SENSITIVE_MARK`). */
  mark: string,
): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const send = g[binding] as ((s: string) => void) | undefined;
  if (typeof send !== "function") return;
  delete g[binding];
  let on = true;
  // What was typed into a password, one-time code or card field (4 characters or more): held here,
  // in this world only and for this document only, so when the document shows it later (a button
  // that repeats a card number) it is replaced by the mark in the text reported of its elements
  // (their name, label, landmark and visible text), and typing it into another field keeps no
  // value either. A later document is not checked: the value never leaves.
  const typed: string[] = [];
  // A show-password toggle can change the type even before the first input event.
  const passwords = new WeakSet<Element>();
  const isPassword = (el: HTMLInputElement) => el.type === "password" || passwords.has(el);
  function* fields(nodes: NodeList) {
    for (const node of Array.from(nodes)) {
      if (node instanceof HTMLInputElement) yield node;
      else if (node instanceof Element) yield* Array.from(node.querySelectorAll("input"));
    }
  }
  const remember = (records: MutationRecord[]) => {
    if (!records.length) return;
    for (const { target, oldValue } of records) {
      if (oldValue?.toLowerCase() === "password" && target instanceof HTMLInputElement) passwords.add(target);
    }
    // A toggle can replace a field. Only match siblings in this batch of changes.
    const parents = new Set<Node>();
    for (const { target, removedNodes } of records) {
      for (const field of fields(removedNodes)) {
        if (isPassword(field)) parents.add(target);
      }
    }
    for (const { target, addedNodes } of records) {
      if (!parents.has(target)) continue;
      for (const field of fields(addedNodes)) passwords.add(field);
    }
  };
  const types = new MutationObserver(remember);
  const observed = new WeakSet<Document | ShadowRoot>();
  const observe = (root: Document | ShadowRoot) => {
    if (observed.has(root)) return;
    types.observe(root, { subtree: true, childList: true, attributeFilter: ["type"], attributeOldValue: true });
    observed.add(root);
  };
  const password = (el: Element) => {
    remember(types.takeRecords());
    return el instanceof HTMLInputElement && isPassword(el);
  };
  g.__turnoTeachStop = () => {
    window.removeEventListener("pointerdown", watchRoots, true);
    window.removeEventListener("keydown", watchRoots, true);
    types.disconnect();
    on = false;
    typed.length = 0;
  };
  // As `sensitive.ts` reads a name, word by word (`userPin`, `card_number`), and also on the name
  // and id as they are (`SECRET_NAME`): the value of such a field (an input, a text area or an
  // editable element) never leaves the page; only its length is reported. A field named only
  // `code`, which the server counts as a one-time code only in a sign-in form, sends its value,
  // and the server keeps none.
  const SECRET_PART = /pass|pwd|otp|totp|hotp|2fa|mfa|tfa|cvv|cvc|csc|secret|token|ssn/;
  const SECRET_RAW = /pass(word|wd|code)?|pwd|otp|totp|2fa|mfa|(^|[^a-z])pin([^a-z]|$)|cvv|cvc|csc|secret|token|ssn/i;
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
    password(el) ||
    /password|one-time-code|cc-/i.test(el.getAttribute("autocomplete") || "") ||
    secretName(el.getAttribute("name") || "") ||
    secretName(el.id || "") ||
    SECRET_RAW.test(`${el.getAttribute("name") || ""} ${el.id || ""}`);
  // A field whose value is a secret for sure, as `sensitive.ts` reads one: its type or
  // autocomplete, or a password, one-time code or card word in its name or id. Only these feed
  // `typed`: a broad name match (`passengerName`) would mark ordinary text the page shows.
  const PASSWORD_WORD = /^(pass|pwd|passwd|passcode|passphrase)$|password/;
  const CODE_WORD = /^(otp|totp|hotp|2fa|mfa|tfa|onetime)$/;
  const strongName = (name: string) => {
    const w = name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    for (let i = 0; i < w.length; i++) {
      if (PASSWORD_WORD.test(w[i]!) || CODE_WORD.test(w[i]!)) return true;
      if (w[i] === "one" && w[i + 1] === "time") return true;
      for (let n = 1; n <= 3 && i + n <= w.length; n++) if (CARD.test(w.slice(i, i + n).join(""))) return true;
    }
    return false;
  };
  const strong = (el: Element) =>
    password(el) ||
    /password|one-time-code|cc-/i.test(el.getAttribute("autocomplete") || "") ||
    strongName(el.getAttribute("name") || "") ||
    strongName(el.id || "");
  const hides = (text: string) => typed.some((t) => text.includes(t));
  const scrubText = (text: string) => typed.reduce((s, t) => s.split(t).join(mark), text);
  // What Playwright counts as visible: a box of some size, and not `visibility: hidden`.
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  /** The inputs of `root` in document order, those in open shadow roots at their host's place. */
  const inputs = (root: Document | ShadowRoot, out: Element[] = []): Element[] => {
    observe(root);
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.localName === "input") out.push(el);
      if (el.shadowRoot) inputs(el.shadowRoot, out);
    }
    return out;
  };
  // Components can attach open roots while teach mode runs.
  const watchRoots = () => inputs(document);
  watchRoots();
  window.addEventListener("pointerdown", watchRoots, true);
  window.addEventListener("keydown", watchRoots, true);
  /**
   * The fields `browser_login` would fill now (the first visible match of each, open shadow roots
   * included, as its locators see them), by CSS path.
   */
  const fills = () => {
    const out: Record<string, string> = {};
    const all = inputs(document);
    for (const [field, selector] of Object.entries(selectors)) {
      const el = all.find((e) => e.matches(selector) && visible(e));
      if (el) out[field] = infoOf(el).css;
    }
    return out;
  };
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
  /**
   * What the page tells of an element. The text it shows (name, label, landmark, visible text) has
   * a typed secret replaced by the mark, unless `own`: the report of the field it was typed into.
   * Identifiers, CSS paths and the form are never changed.
   */
  const describe = (el: Element, own = false): Seen => {
    const form = (el as HTMLInputElement).form ?? el.closest("form");
    const seen = seenOf(el);
    const info = infoOf(el);
    if (own && password(el)) info.type = "password";
    const shown =
      own || !typed.length
        ? { seen, info }
        : {
            seen: {
              ...seen,
              name: scrubText(seen.name),
              label: scrubText(seen.label),
              landmark: scrubText(seen.landmark),
            },
            info: { ...info, text: scrubText(info.text) },
          };
    return { ...shown, form: form ? infoOf(form).css : "" };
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
    const input = el.localName === "input" ? { fills: fills() } : {};
    if (secret(el) || hides(value)) {
      if (strong(el) && value.length >= 4 && !typed.includes(value)) {
        typed.push(value);
        typed.sort((a, b) => b.length - a.length);
      }
      post({ kind: "type", el: describe(el, true), sensitive: true, chars: value.length, ...input });
    } else post({ kind: "type", el: describe(el), value, chars: value.length, ...input });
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
  /** A typing step's field (its CSS path), for a sign-in that takes it in. */
  field?: string;
  /** A submit the person made (a click on a button, Enter): a sign-in takes in no typing before it. */
  submit?: boolean;
  /** A click on a button that is no show-password toggle: a formless sign-in takes in no typing before it. */
  button?: boolean;
  /** For a click: when the page reported it (ms since the epoch), for a passkey request it may start. */
  at?: number;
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

/**
 * Sign-in on a site of the vault, laid out for a `browser_login` that submits the form: what the
 * person does in the form goes before it, and the person's own submit after it is a step that a
 * replay skips when `browser_login` submitted (`FlowStep.signInSubmit`). So the flow replays the
 * same whatever the vault's submit setting and the identity's policy say at replay.
 */
interface SignIn extends Place {
  /** The form it was typed into (its CSS path), empty when none. */
  form: string;
  /** The steps of the form, replaced by the one `browser_login`. */
  login: number;
  /**
   * The fields (CSS paths) `browser_login` fills on this page: the secret that started it, and
   * the user name and code fields it would fill then. Typing into them is part of it.
   */
  fields: Set<string>;
  /**
   * Clicks on buttons that submit nothing, made while the sign-in is open: held until it is clear
   * whether they were the sign-in (`settle`).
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
  field?: string;
  submit?: boolean;
  button?: boolean;
  at?: number;
  /**
   * Made on the page and in the form of the open sign-in (a key, a box, a choice): it leaves the
   * sign-in open. Any other step ends it first (`settle`).
   */
  inside?: boolean;
  /** The id of the step to put it before (the sign-in's `browser_login`, which may submit). */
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
  /** Input came after the flow held `MAX_FLOW_STEPS` steps, and was not written down. */
  private dropped = false;
  /** The vault's values could not all be read from the secret store as teach mode started. */
  private unread = false;
  private readonly onPage = (page: Page) => void this.watchPage(page, true);
  private readonly unwatch: (() => void)[] = [];
  /** The vault sites that hold passkeys, whose frames the passkey probe watches. */
  private passkeySites: VaultSite[] = [];
  private passkeyProbe: PasskeyProbe | undefined;
  /** Each tab's latest arming of the probe: arming again replaces it. */
  private readonly passkeyDisarms = new Map<Page, () => void>();
  /** The requests that started with a `publicKey` member (only those are passkey requests), by id. */
  private readonly passkeyAsked = new Map<string, PasskeyStart>();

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
    // Before the first input: a vault value typed by hand must be known as one. A store that
    // could not be read (for every site or some) is said in the panel and the CLI (`unread`).
    this.vault = await vaultValues(this.identity.id, {
      env: this.identity.env,
      ...(this.store ? { store: this.store } : {}),
    }).catch(() => new VaultValues([], false));
    this.unread = !this.vault.complete;
    const policy = readIdentitySettings(this.identity.id, this.identity.env)?.policy;
    // Under `userVerification: "person"` replay refuses the passkey method: the click stays the step.
    if (
      !policy?.disabled?.includes("passkey") &&
      !policy?.disabled?.includes("login") &&
      policy?.passkey?.userVerification !== "person"
    )
      this.passkeySites = (vaultSummary(this.identity.id, this.identity.env)?.sites ?? [])
        .map((s) => vaultSite(this.identity.id, s, this.identity.env)?.site)
        .filter((s): s is VaultSite => (s?.passkeys ?? 0) > 0);
    if (this.passkeySites.length) {
      this.passkeyProbe = createPasskeyProbe(
        (r, page, frame) => this.passkeyReport(page, frame.url(), frame === page.mainFrame(), r),
        0,
      );
      this.unwatch.push(() => {
        for (const disarm of this.passkeyDisarms.values()) disarm();
        this.passkeyDisarms.clear();
      });
    }
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const first = page ?? pages[pages.length - 1] ?? (await this.context.newPage());
    if (url) {
      await first.goto(url, { waitUntil: "domcontentloaded" });
      // Without its query and fragment, and a URL credential as its mark, as every address a flow
      // keeps (they can carry tokens); the panel shows the person the address as it is.
      const at = this.pageUrl(first.url()) ?? new URL(url).origin;
      this.add({ tool: "browser_navigate", args: { url: at } }, [], { detail: shortUrl(first.url()) });
    }
    this.lastPage = first;
    await first.bringToFront().catch(() => {});
    this.context.on("page", this.onPage);
    for (const p of this.context.pages()) await this.watchPage(p, false);
  }

  get count(): number {
    return this.steps.length;
  }

  /**
   * True when the vault's values could not all be read as teach mode started: a vault value typed
   * by hand may then keep its text as the default.
   */
  get vaultUnread(): boolean {
    return this.unread;
  }

  /** True once input came that the flow had no room for (`MAX_FLOW_STEPS`). */
  get full(): boolean {
    return this.dropped;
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
          const at = this.pageUrl(page.url());
          this.add(
            {
              tool: "browser_file_upload",
              args: { paths: [""] },
              ...(at ? { url: at } : {}),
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
      if (this.passkeyProbe) {
        const arm = () => void this.armPasskeys(page);
        page.on("domcontentloaded", arm);
        this.unwatch.push(() => page.off("domcontentloaded", arm));
        arm();
      }
      page.once("close", () => {
        this.sessions.delete(page);
        this.passkeyDisarms.delete(page);
        void cdp.detach().catch(() => {});
      });
      await cdp.send("Page.enable");
      const { frameTree } = await cdp.send("Page.getFrameTree");
      await this.listen(entry, frameTree.frame.id);
    } catch {
      /* a tab that closed meanwhile */
    }
  }

  /** The passkey probe on the frames of the vault sites that hold passkeys, until teach mode stops. */
  private async armPasskeys(page: Page): Promise<void> {
    const probe = this.passkeyProbe;
    if (!probe || this.stopped || page.isClosed()) return;
    const disarm = await probe
      // The person acts here, not turno: no action waits on it, so it has no bound.
      .arm(page, (f) => this.passkeySites.some((s) => originAllowed(s, f.url())), { ms: Number.POSITIVE_INFINITY })
      .catch(() => undefined);
    if (!disarm) return;
    this.passkeyDisarms.get(page)?.();
    if (this.stopped) disarm();
    else this.passkeyDisarms.set(page, disarm);
  }

  /**
   * A passkey request that settled in a frame of a vault site: one that signed in becomes
   * `browser_login` with `method: "passkey"`, replacing the click on this page that started it
   * (`startedBy`); one that created a passkey is no step.
   */
  private passkeyReport(page: Page, frameUrl: string, top: boolean, r: PasskeyReport): void {
    if (this.stopped) return;
    // A password or federated credential request (no publicKey) is no passkey: its settle does not say, its start does.
    if (r.phase === "start") {
      if (r.publicKey) this.passkeyAsked.set(r.id, { at: Date.now(), top, kind: passkeyKind(r) });
      return;
    }
    const start = this.passkeyAsked.get(r.id);
    this.passkeyAsked.delete(r.id);
    if (!start || !r.ok || r.op !== "get") return;
    const site = this.passkeySites.find((s) => originAllowed(s, frameUrl));
    if (!site) return;
    const place = this.placeOf(page);
    const last = this.steps[this.steps.length - 1];
    if (
      last?.step.tool === "browser_click" &&
      last.place?.page === place.page &&
      last.place.doc === place.doc &&
      !last.locked &&
      startedBy(r.op, start, last.at)
    ) {
      this.steps.pop();
      this.changed();
    }
    this.toTab(page);
    this.add(
      { tool: "browser_login", args: { site: site.site, method: "passkey" } },
      [],
      { detail: `${site.site} (passkey)` },
      { place },
    );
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
        expression: `(${teachPage.toString()})(${JSON.stringify(BINDING)}, ${seenInPage.toString()}, ${elementInfoInPage.toString()}, ${JSON.stringify(LOGIN_SELECTORS)}, ${JSON.stringify(SENSITIVE_MARK)})`,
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

  /** A page's address as the flow keeps it (`savedPageUrl`): a URL credential reads its mark. */
  private pageUrl(url: string): string | undefined {
    return savedPageUrl(url, this.redactor, this.vault);
  }

  /** A navigation of a tab's top document: a step when the person typed the address. */
  private async navigated(page: Page, cdp: CDPSession, url: string): Promise<void> {
    if (this.stopped) return;
    const history = await cdp.send("Page.getNavigationHistory").catch(() => undefined);
    const entry = history?.entries[history.currentIndex];
    if (!entry || !TYPED.has(entry.transitionType) || !/^https?:/.test(url)) return;
    const at = this.pageUrl(entry.url || url);
    if (!at) return;
    this.toTab(page);
    this.add(
      { tool: "browser_navigate", args: { url: at } },
      [],
      { detail: shortUrl(entry.url || url) },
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
    // A step in the open sign-in's page and form leaves it open, and goes before its
    // `browser_login`, which may send the form.
    const s = this.signIn;
    const inside = this.within(place, r);
    const here: StepExtra = { place, ...(inside && s ? { inside, before: s.login } : {}) };
    if (r.kind === "key") {
      // Enter on the sign-in (without a form, on one of its fields) is the person's submit.
      const onIt = !!r.el && !!s && (s.form !== "" || s.fields.has(r.el.info.css));
      const signInSubmit = r.key === "Enter" && onIt && this.endsSignIn(place, r.el?.form);
      this.add(
        { tool: "browser_press_key", args: { key: r.key }, ...(signInSubmit ? { signInSubmit } : {}) },
        [],
        { detail: r.key },
        {
          ...(signInSubmit ? { place } : here),
          ...(r.el ? { form: r.el.form } : {}),
          ...(r.key === "Enter" ? { submit: true } : {}),
        },
      );
      return;
    }
    const target = this.targetOf(r.el, url);
    const label = target.description;
    const plain = this.pageUrl(url);
    const at = plain ? { url: plain } : {};
    if (r.kind === "click") {
      // Without a form a button submits nothing: on a page that signs in from script, it is a
      // button the sign-in holds (`holds`).
      const submit = r.el.form !== "" && submitLike(r.el.info);
      const signInSubmit = submit && this.endsSignIn(place, r.el.form);
      const words = [r.el.seen.name, r.el.seen.label, r.el.info.name, r.el.info.id, r.el.info.text].join(" ");
      const toggle = TOGGLE.test(words) && !NOT_TOGGLE.test(words);
      const button = (r.el.info.tag === "button" || r.el.seen.role === "button") && !toggle;
      if (!submit && this.holds(place, r.el, toggle)) {
        this.signIn!.held.push({
          step: { tool: "browser_click", args: {}, targets: { target }, ...at },
          view: { target: label },
          extra: { place, form: r.el.form, at: r.at },
          toggle,
        });
        return;
      }
      this.add(
        { tool: "browser_click", args: {}, targets: { target }, ...at, ...(signInSubmit ? { signInSubmit } : {}) },
        [],
        { target: label },
        {
          ...(signInSubmit ? { place } : here),
          form: r.el.form,
          ...(submit ? { submit } : {}),
          ...(button ? { button } : {}),
          at: r.at,
        },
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
    const code = input && (kind === "one-time code" || oneTimeCode(info, form, url));
    // A password or one-time code input, as browser_login would fill it: the first visible one of
    // the page. Only such a secret starts a sign-in.
    const secretKind: LoginField | undefined = input && kind === "password" ? "password" : code ? "code" : undefined;
    // A password field whose toggle shows its text (type text now) is no match of browser_login's
    // selector: with no other password field in sight, it is the one browser_login fills at replay.
    const loginSecret =
      secretKind !== undefined &&
      (r.fills?.[secretKind] === info.css || (secretKind === "password" && !!r.fills && !r.fills.password));
    // A vault value typed by hand (the user name) keeps no value; it starts no sign-in.
    const vaultValue = value !== "" && this.vault.holds(value);
    const sensitive =
      r.sensitive === true || kind !== undefined || code || vaultValue || (value !== "" && this.redactor.covers(value));
    // Typing into a field the open sign-in fills (the user name, again or first after the
    // secret) is part of it.
    if (s && s.page === place.page && s.doc === place.doc && s.fields.has(info.css)) return;
    if (loginSecret && this.signInAt(place, url, form, info.css, secretKind, r.fills ?? {})) return;
    const slot: Slot = {
      path: "text",
      value: sensitive ? "" : value,
      sensitive,
      ...(label ? { label, description: label } : {}),
    };
    this.add(
      { tool: "browser_type", args: { text: "" }, targets: { target }, ...at },
      [slot],
      { target: label, chars: r.chars },
      { ...here, locked: sensitive, form, field: info.css },
    );
  }

  /**
   * True when the vault can fill a one-time code for `site` at replay: it holds a TOTP secret for
   * it, and the identity's policy does not turn TOTP off. Read when the code is typed.
   */
  private codeFor(site: VaultSite): boolean {
    if (!site.totp) return false;
    try {
      return readIdentitySettings(this.identity.id, this.identity.env)?.policy?.disabled?.includes("totp") !== true;
    } catch {
      return false;
    }
  }

  /**
   * A password or a one-time code typed on a page of a vault site, into the field browser_login
   * fills: the typing of this document into the fields it fills becomes `browser_login` with the
   * site's name. A code starts one only when the vault can fill it (`codeFor`): a code sent by
   * text message or mail stays a step that asks for it at each run. True when it did.
   */
  private signInAt(
    place: Place,
    url: string,
    form: string,
    field: string,
    kind: LoginField,
    fills: Partial<Record<LoginField, string>>,
  ): boolean {
    const summary = vaultSummary(this.identity.id, this.identity.env);
    const site = summary?.sites
      .map((s) => vaultSite(this.identity.id, s, this.identity.env)?.site)
      .find((s) => s && originAllowed(s, url));
    if (!site) return false;
    if (kind === "code" && !this.codeFor(site)) return false;
    const open = this.signIn;
    if (open && open.page === place.page && open.doc === place.doc) {
      open.fields.add(field);
      return true;
    }
    // The user name field browser_login fills now, and the code field when the vault can fill a
    // code: the typing into them in this document goes into the sign-in, across a box checked, a
    // key or a click on a button that submits nothing. It stops at a submit (a click on a submit
    // button of a form, or Enter in this form) and, without a form, at a click on a button other
    // than a show-password toggle: what came before it was sent already, as the first page of a
    // sign-in in two steps.
    const fields = new Set([field]);
    if (fills.username) fields.add(fills.username);
    if (fills.code && this.codeFor(site)) fields.add(fills.code);
    for (let i = this.steps.length - 1; i >= 0; i--) {
      const t = this.steps[i]!;
      if (t.place?.page !== place.page) continue;
      if (t.place.doc !== place.doc) break;
      if (t.submit && (t.step.tool === "browser_click" || t.form === form)) break;
      // Without a form, a button other than a show-password toggle may have sent what came before
      // it (a page that asks the user name first and moves on from script).
      if (!form && t.button) break;
      if (t.step.tool === "browser_type" && t.field !== undefined && fields.has(t.field)) this.steps.splice(i, 1);
    }
    // A password sign-in replays as one: under `auto`, a site that offers passkeys by then would
    // sign in with one, and the person's submit after it would run on the signed-in page.
    const login = this.add({ tool: "browser_login", args: { site: site.site, method: "password" } }, [], {
      detail: site.site,
    });
    this.signIn = { ...place, form, login, fields, held: [] };
    return true;
  }

  /**
   * A click on a button that submits nothing (no type submit), made on the page of an open
   * sign-in: a show-password toggle, or the sign-in itself when the page signs in from script. A
   * switch, a box, a tab or a cookie banner's button is never one.
   */
  private holds(place: Place, el: Seen, toggle: boolean): boolean {
    const s = this.signIn;
    if (!s || s.page !== place.page || s.doc !== place.doc) return false;
    if (el.info.tag !== "button" && el.seen.role !== "button") return false;
    if (NOT_SUBMIT_ROLES.has(el.seen.role) || consent(el)) return false;
    // Without a form, a second such button (an app's own, after a sign-in from script) ends the
    // sign-in instead.
    return toggle || !!s.form || !s.held.some((h) => !h.toggle);
  }

  /**
   * True when a step of `r` at `place` leaves the open sign-in open: on its page and document, a
   * box checked, a choice, a key, or a cookie banner's button. With a form, any other click or
   * typing in it does too, and a key in it; without one, keys and typing on its fields. A link,
   * a key outside it (Escape on the page) and anything else end it.
   */
  private within(place: Place, r: Report): boolean {
    const s = this.signIn;
    if (!s || s.page !== place.page || s.doc !== place.doc) return false;
    if (r.kind === "key") {
      if (!r.el) return r.key !== "Escape" && s.form !== "";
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
   * the end of teach mode): the held clicks are the person's way of signing in, so the last one
   * stays a step after `browser_login` (whose Enter may not submit a page that signs in from
   * script) and the others go before it, but a show-password toggle does not.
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
   * The person's submit of the sign-in's form ends it. True when it did: the submit stays a step
   * after `browser_login`, marked so a replay skips it when `browser_login` submitted the form.
   */
  private endsSignIn(place: Place, form: string | undefined): boolean {
    const s = this.signIn;
    if (!s || form === undefined || s.page !== place.page || s.doc !== place.doc || s.form !== form) return false;
    this.signIn = undefined;
    // The clicks held before it were not the sign-in: they stay steps before it, but a
    // show-password toggle.
    this.keepHeld(
      s,
      s.held.filter((h) => !h.toggle),
    );
    return true;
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
    // Neither the server's redacted values nor the vault's (a signed-in user's name on a button),
    // nor what the page replaced by the mark (a value typed into a secret field, shown again).
    const shows = (text: string) =>
      this.redactor.covers(text) || this.vault.shows(text) || text.includes(SENSITIVE_MARK);
    const fingerprint = redactFingerprint(redactFingerprint(fp, this.redactor), this.vault);
    const locators = locatorsOf(el.seen.role, el.seen.name, el.info).filter((l) => !shows(l.selector));
    const named = el.info.name && !shows(el.info.name) ? el.info.name : undefined;
    const description = fingerprint.name || fingerprint.label || named || undefined;
    return { ...(description ? { description } : {}), locators, fingerprint };
  }

  private add(step: FlowStep, slots: Slot[], view: Omit<TaughtView, "id" | "tool">, extra: StepExtra = {}): number {
    // A step outside the open sign-in ends it first, so what it held comes before this step.
    if (!extra.inside) this.settle();
    if (this.steps.length >= MAX_FLOW_STEPS) {
      // Said once, in the panel and to `turno-browser teach`: nothing more is written down.
      if (!this.dropped) {
        this.dropped = true;
        this.changed();
      }
      return 0;
    }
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
