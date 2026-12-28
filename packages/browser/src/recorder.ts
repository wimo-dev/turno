import type { Page } from "patchright-core";
import type { IdentityRef } from "./engine.js";
import {
  AUTO_PREFIX,
  type Flow,
  FlowError,
  type FlowParam,
  type FlowStep,
  type FlowLocator,
  type FlowTarget,
  MAX_FLOW_STEPS,
  assertFlowName,
  describeStep,
  flowFormat,
  flowPath,
  getPath,
  rotateAutoFlows,
  setPath,
  writeFlow,
  writeFlowLater,
} from "./flows.js";
import { existsSync } from "node:fs";
import type { SecretStore } from "turno-core/secrets";
import {
  ActionCache,
  actionCachePath,
  differences,
  fingerprintFrom,
  redactFingerprint,
  refusal,
} from "./fingerprint.js";
import type { Redactor } from "./redact.js";
import { focusedField, secretField, writesText } from "./sensitive.js";
import { DEFAULT_ACTION_TIMEOUT_MS, type ElementInfo, type TargetRead, TargetReads } from "./target-read.js";
import { VaultValues, vaultValues } from "./vault.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";
import { type VerificationStep, verificationLines, verifyFlowsEnabled, verifySavedFlow } from "./verify-flow.js";

/**
 * Flow recording. While a session records (the agent called `browser_record`, or the
 * identity has `record.flows`), every successful browser action is kept as a flow step, with
 * the element it acted on found again in several ways. The host calls `capture` before a stock
 * tool runs (the snapshot ref still points at the element then) and `commit` after it worked.
 *
 * Secrets never reach a flow file:
 *
 * - Typed text is always a parameter. It keeps what was typed as its default only when the
 *   field is not sensitive: a password field, an `autocomplete` of a password, a one-time code
 *   or a card, a field named like one (`password`, `otp`, `pin`, `cvv`, `token`, `cardnumber`...),
 *   or a value of the identity's vault. The vault's values are read from the secret store when a
 *   named recording starts (for the identity's own recording, before its first typed step is
 *   kept), and held in memory only. While a read that failed stands (30 seconds, then the next
 *   step reads again), every typed value keeps no default. The agent can mark more parameters
 *   sensitive when it stops a named recording, which is held in memory until then.
 * - `browser_login` is recorded as its site name and the method it signed in with (`password`
 *   or `passkey`); the values are read from the vault again at replay.
 * - Nothing else of a page (snapshots, results, values of other fields) is stored.
 */

/** How many flows an identity keeps that it recorded by itself. */
const KEEP_AUTO_FLOWS = 20;

/** The element arguments of each tool a flow records; `browser_fill_form` has one per field. */
const TARGETS: Record<string, readonly string[]> = {
  browser_navigate: [],
  browser_navigate_back: [],
  browser_navigate_forward: [],
  browser_reload: [],
  browser_click: ["target"],
  browser_hover: ["target"],
  browser_type: ["target"],
  browser_select_option: ["target"],
  browser_check: ["target"],
  browser_uncheck: ["target"],
  browser_drag: ["startTarget", "endTarget"],
  browser_press_key: [],
  browser_wait_for: [],
  browser_handle_dialog: [],
  browser_tabs: [],
  browser_file_upload: [],
  browser_fill_form: [],
};

export { type ElementInfo, elementInfoInPage } from "./target-read.js";

/** True when a flow keeps calls of this tool. */
function recordsTool(name: string, args: Record<string, unknown>): boolean {
  if (!(name in TARGETS)) return false;
  // Listing tabs changes nothing.
  return !(name === "browser_tabs" && (args.action ?? "list") === "list");
}

/** Playwright's attribute value syntax: `"Sign in"s` (exact) for role and text selectors. */
function quoteExact(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"s`;
}

/** A CSS string with its quotes escaped, for `:text-is()`. */
function quoteCss(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Role and accessible name from Playwright's generated locator when it is a role locator
 * (`internal:role=button[name="Sign in"i]`). Asking the element for its aria snapshot instead
 * would renumber the page's refs and break the call the agent is making.
 */
export function roleFromSelector(selector: string): { role: string; name?: string } | undefined {
  const m = /internal:role=([a-z]+)(?:\[name="((?:[^"\\]|\\.)*)"[is]?\])?$/.exec(selector);
  if (!m) return undefined;
  return { role: m[1]!, ...(m[2] ? { name: JSON.parse(`"${m[2]}"`) as string } : {}) };
}

const ROLE_SKIP = new Set(["generic", "text", "none", "presentation", "paragraph"]);

const REF = /^(f\d+)?e\d+$/;

/**
 * The element a target names, found again four ways: Playwright's own locator for it, its role
 * and accessible name, its visible text and a CSS path. Elements in a frame keep the frame hop
 * Playwright's locator starts with. Undefined when the element is not on the page.
 *
 * What the page says about it (its info and its fingerprint's input) is one read (`reads`), which
 * the checks before the action share; a ref's generated locator is resolved beside it.
 */
async function captureTarget(
  page: Page,
  target: string,
  element: string | undefined,
  reads: TargetReads,
): Promise<{ target: FlowTarget; info?: ElementInfo; label?: string } | undefined> {
  const isRef = REF.test(target);
  const description = element?.trim() || undefined;
  const out: FlowTarget = {
    ...(description ? { description } : {}),
    locators: [],
    ...(isRef ? { ref: target } : {}),
  };
  let generated: string | undefined;
  let reading: Promise<TargetRead | undefined>;
  if (isRef) {
    reading = reads.read(page, target);
    try {
      generated = ((await page.locator(`aria-ref=${target}`).normalize()) as unknown as { _selector?: string })
        ._selector;
    } catch {
      return undefined; // the ref is not in the current snapshot: upstream fails the call the same way
    }
  } else {
    // A selector or locator the agent wrote: upstream takes it again as is on replay.
    generated = target;
    try {
      page.locator(target);
    } catch {
      return { target: { ...out, locators: [{ kind: "generated", selector: target }] } };
    }
    reading = reads.read(page, target);
  }
  let frame = "";
  if (generated) {
    out.locators.push({ kind: "generated", selector: generated });
    const hop = generated.lastIndexOf("internal:control=enter-frame >> ");
    if (hop >= 0) frame = generated.slice(0, hop + "internal:control=enter-frame >> ".length);
  }
  const aria = generated ? roleFromSelector(generated) : undefined;
  if (aria?.name && !ROLE_SKIP.has(aria.role))
    out.locators.push({ kind: "role", selector: `${frame}internal:role=${aria.role}[name=${quoteExact(aria.name)}]` });
  const read = await reading;
  const info = read?.info;
  if (info) out.locators.push(...pageLocators(info, frame));
  out.locators = out.locators.filter((l, i) => out.locators.findIndex((m) => m.selector === l.selector) === i);
  const fingerprint = fingerprintFrom(read?.seen, page.url());
  if (fingerprint) out.fingerprint = fingerprint;
  const label = aria?.name ?? info?.name ?? description;
  return { target: out, ...(info ? { info } : {}), ...(label ? { label } : {}) };
}

/** The text and CSS path locators of an element, after a frame hop when it is in a frame. */
function pageLocators(info: ElementInfo, frame = ""): FlowLocator[] {
  const out: FlowLocator[] = [];
  const field = ["input", "textarea", "select"].includes(info.tag);
  // The tag keeps the text from matching another element (a heading that reads like the button).
  if (info.text && !field)
    out.push({ kind: "text", selector: `${frame}css=${info.tag}:text-is(${quoteCss(info.text)})` });
  if (info.css) out.push({ kind: "css", selector: `${frame}css=${info.css}` });
  return out;
}

/**
 * The locators of an element read in the page (teach mode, with no snapshot ref): its role and
 * accessible name, its text and its CSS path, in replay's order.
 */
export function locatorsOf(role: string, name: string, info: ElementInfo): FlowLocator[] {
  return [
    ...(name && !ROLE_SKIP.has(role)
      ? [{ kind: "role" as const, selector: `internal:role=${role}[name=${quoteExact(name)}]` }]
      : []),
    ...pageLocators(info),
  ];
}

/** A typed value of a step, before each draft gives it a parameter name. */
export interface Slot {
  path: string;
  value: string;
  sensitive: boolean;
  /** No default either (a file to upload, given at replay). */
  noDefault?: boolean;
  label?: string;
  description?: string;
}

/** A step captured before its tool ran; committed only when the tool worked. */
export interface PendingStep {
  step: FlowStep;
  slots: Slot[];
  verificationOnly?: true;
  /** Why the action must not run: a selector the cache knows finds another element now. */
  refused?: string;
}

/** A parameter name from a field's label: "E-mail address" is `e_mail_address`. */
function paramBase(label: string | undefined): string {
  const slug = (label ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return slug || "text";
}

/** One flow being recorded (or taught, `teach.ts`). */
export class Draft {
  readonly params: FlowParam[] = [];
  readonly steps: FlowStep[] = [];
  readonly created = new Date().toISOString();
  full = false;
  constructor(
    readonly name: string,
    readonly description?: string,
  ) {}

  private param(slot: Slot): string {
    const base = paramBase(slot.label);
    let name = base;
    for (let n = 2; this.params.some((p) => p.name === name); n++) name = `${base}_${n}`;
    this.params.push({
      name,
      sensitive: slot.sensitive,
      ...(slot.sensitive || slot.noDefault ? {} : { default: slot.value }),
      ...(slot.description ? { description: slot.description } : {}),
    });
    return name;
  }

  /** Adds a step; false once the flow is full. */
  add(pending: PendingStep): boolean {
    if (this.steps.length >= MAX_FLOW_STEPS) {
      this.full = true;
      return false;
    }
    const step = structuredClone(pending.step);
    for (const slot of pending.slots) setPath(step.args, slot.path, { $param: this.param(slot) });
    this.steps.push(step);
    return true;
  }

  flow(identity: string): Flow {
    return {
      version: flowFormat(this.steps),
      name: this.name,
      ...(this.description ? { description: this.description } : {}),
      identity,
      created: this.created,
      updated: new Date().toISOString(),
      params: this.params.map((p) => ({ ...p })),
      steps: this.steps.map((s) => structuredClone(s)),
    };
  }
}

/** An address that `plainUrl` cannot read, cut as text at its first `?` or `#`. */
function withoutQuery(url: string): string {
  return url.replace(/[?#][\s\S]*$/, "");
}

/** The URL of a page without its query and fragment (they can carry tokens). */
export function plainUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol === "about:") return undefined;
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * The address of the page a step ran on, as a flow saves it: without its query and fragment, and
 * with a URL credential's mark in place of its value (`Redactor.flowText`, then each further
 * redactor, such as the vault's values read for a recording). Undefined when it has none.
 */
export function savedPageUrl(url: string, ...redactors: readonly Pick<Redactor, "flowText">[]): string | undefined {
  const plain = plainUrl(url);
  return plain === undefined ? undefined : redactors.reduce((out, r) => r.flowText(out), plain);
}

/**
 * How long a read of the vault's values that failed (a locked store, a cancelled prompt) stands
 * before the store is asked again: each read starts the store's program once per site.
 */
const VAULT_RETRY_MS = 30_000;

/** The recorder of one MCP session. */
export class FlowRecorder {
  private named: Draft | undefined;
  private overwrite = false;
  private auto: Draft | undefined;
  private suspended = 0;
  private verification: VerificationStep[] | undefined;
  private readChecks = 0;
  /**
   * The vault's values, read once per named recording (and once for the identity's own). A read
   * that failed stands for `VAULT_RETRY_MS`, then the next step reads again.
   */
  private vaultLoad: Promise<VaultValues> | undefined;
  /** When the read in `vaultLoad` was found to have failed. */
  private vaultFailedAt: number | undefined;

  /** The fingerprints of what the identity's actions worked on (`fingerprint.ts`). */
  readonly cache: ActionCache;

  constructor(
    private readonly identity: IdentityRef,
    private readonly redactor: Redactor,
    /** identity.json `record.flows`: record every session as `auto-<time>`. */
    private readonly autoFlows: () => boolean,
    /** The secret store the vault's values are read from (tests pass one); default: this machine's. */
    private readonly store?: SecretStore,
    /** The clock that times a retry of a failed vault read (tests pass one). */
    private readonly now: () => number = Date.now,
  ) {
    this.cache = ActionCache.for(actionCachePath(identity.id, identity.env), redactor);
  }

  /** True when a step would be kept now. */
  get active(): boolean {
    return this.suspended === 0 && (this.named !== undefined || this.autoFlows());
  }

  get recording(): { name: string; steps: number; params: number; full: boolean } | undefined {
    const d = this.named;
    return d && { name: d.name, steps: d.steps.length, params: d.params.length, full: d.full };
  }

  start(name: string, description: string | undefined, overwrite: boolean): void {
    assertFlowName(name);
    if (name.startsWith(AUTO_PREFIX))
      throw new FlowError(`flow names starting with "${AUTO_PREFIX}" are kept for the identity's own recordings`);
    if (this.named) throw new FlowError(`already recording flow "${this.named.name}"; stop or cancel it first`);
    if (!overwrite && existsSync(flowPath(this.identity.id, name, this.identity.env)))
      throw new FlowError(`flow "${name}" exists; pass overwrite: true to replace it, or pick another name`);
    this.named = new Draft(name, description);
    this.verification = verifyFlowsEnabled(this.identity.env) ? [] : undefined;
    this.readChecks = 0;
    this.overwrite = overwrite;
    // Read again for this recording, from its start: a site added to the vault since counts.
    void this.loadVault();
  }

  /**
   * The vault's values; none when the vault is empty or the machine has no secret store. A read
   * that could not reach the store (for every site or some) is not `complete`; it stands for
   * `VAULT_RETRY_MS`, so the steps meanwhile (and the host's check in the same step) share it,
   * then the next step reads again.
   */
  vaultValues(): Promise<VaultValues> {
    const stale = this.vaultFailedAt !== undefined && this.now() - this.vaultFailedAt >= VAULT_RETRY_MS;
    return this.vaultLoad && !stale ? this.vaultLoad : this.loadVault();
  }

  private loadVault(): Promise<VaultValues> {
    this.vaultFailedAt = undefined;
    const failed = () => {
      if (this.vaultLoad === load) this.vaultFailedAt = this.now();
    };
    const load: Promise<VaultValues> = vaultValues(this.identity.id, {
      env: this.identity.env,
      ...(this.store ? { store: this.store } : {}),
    }).then(
      (values) => {
        if (!values.complete) failed();
        return values;
      },
      () => {
        failed();
        return new VaultValues([], false);
      },
    );
    this.vaultLoad = load;
    return load;
  }

  /** Forget the vault's values: the next recording reads them again. */
  private dropVault(): void {
    this.vaultLoad = undefined;
    this.vaultFailedAt = undefined;
  }

  /**
   * True when a typed value must keep no default: a vault value, one the redactor hides, or any
   * value while the vault's values could not all be read (it may be one of them).
   */
  private secretValue(value: string, vault: VaultValues): boolean {
    return value !== "" && (vault.holds(value) || !vault.complete || this.redactor.covers(value));
  }

  /** Saves the named flow, with `sensitive` parameters' values dropped. */
  stop(
    sensitive: readonly string[] = [],
    description?: string,
  ): { flow: Flow; file: string; verification?: VerificationStep[] } {
    const draft = this.named;
    if (!draft) throw new FlowError("no flow is being recorded; start one with action start");
    const unknown = sensitive.filter((s) => !draft.params.some((p) => p.name === s));
    if (unknown.length)
      throw new FlowError(
        `no parameter ${unknown.map((u) => `"${u}"`).join(", ")} in this flow (its parameters: ${draft.params.map((p) => p.name).join(", ") || "none"})`,
      );
    if (!draft.steps.length)
      throw new FlowError("the flow has no steps yet; nothing was saved (cancel it, or act first)");
    const flow = draft.flow(this.identity.id);
    if (description) flow.description = description;
    for (const p of flow.params)
      if (sensitive.includes(p.name)) {
        p.sensitive = true;
        delete p.default;
      }
    if (!this.overwrite && existsSync(flowPath(this.identity.id, flow.name, this.identity.env)))
      throw new FlowError(`flow "${flow.name}" was saved by someone else meanwhile; stop with another name`);
    const file = writeFlow(this.identity.id, flow, this.identity.env);
    this.named = undefined;
    const verification = this.verification?.map((entry) =>
      entry.readCheck ? entry : { ...entry, step: flow.steps[entry.number - 1]! },
    );
    this.verification = undefined;
    // Not held past the recording: the next one (or the identity's own) reads them again.
    this.dropVault();
    return { flow, file, ...(verification ? { verification } : {}) };
  }

  cancel(): boolean {
    const had = this.named !== undefined;
    this.named = undefined;
    this.verification = undefined;
    this.dropVault();
    return had;
  }

  /** Runs `fn` without recording its steps (a replay is recorded as one step). */
  async suspend<T>(fn: () => Promise<T>): Promise<T> {
    this.suspended++;
    try {
      return await fn();
    } finally {
      this.suspended--;
    }
  }

  /**
   * A stock tool call about to run, as a step; undefined when it is not one a flow keeps. `reads`
   * holds what the call's checks already read of its targets (`target-read.ts`).
   */
  async capture(
    tool: string,
    args: Record<string, unknown>,
    page: Page | undefined,
    reads: TargetReads = new TargetReads(),
    includeRead = false,
  ): Promise<PendingStep | undefined> {
    const verificationOnly =
      includeRead &&
      this.verification !== undefined &&
      this.readChecks < MAX_FLOW_STEPS &&
      (tool === "browser_snapshot" || tool === "browser_read" || tool === "browser_extract");
    if (!this.active || (!verificationOnly && !recordsTool(tool, args))) return undefined;
    const { element: _element, startElement: _start, endElement: _end, ...rest } = args;
    const step: FlowStep = { tool, args: structuredClone(rest) };
    const slots: Slot[] = [];
    // A browser_navigate step keeps its address without query or fragment (they can carry tokens).
    if (tool === "browser_navigate" && typeof args.url === "string")
      step.args.url = plainUrl(args.url) ?? withoutQuery(args.url);
    const paths =
      tool === "browser_fill_form" && Array.isArray(args.fields)
        ? (args.fields as unknown[]).map((_, i) => `fields.${i}.target`)
        : tool === "browser_read" && typeof args.target === "string" && args.target
          ? ["target"]
          : (TARGETS[tool] ?? []);
    const describedBy: Record<string, string | undefined> = {
      target: args.element as string | undefined,
      startTarget: args.startElement as string | undefined,
      endTarget: args.endElement as string | undefined,
    };
    const infos: Record<string, { info?: ElementInfo; label?: string }> = {};
    let refused: string | undefined;
    const types =
      tool === "browser_type" ||
      tool === "browser_fill_form" ||
      (tool === "browser_handle_dialog" && typeof args.promptText === "string");
    const vault = types || paths.length ? await this.vaultValues() : VaultValues.none;
    /** A name or selector that shows a vault value: the server's, or one read for this recording. */
    const shows = (text: string) => this.redactor.covers(text) || vault.shows(text);
    for (const path of paths) {
      const value = getPath(args, path);
      if (typeof value !== "string" || !page) return undefined;
      const fieldName = path.startsWith("fields.")
        ? (getPath(args, path.replace(/target$/, "name")) as string)
        : undefined;
      const captured = await captureTarget(page, value, describedBy[path] ?? fieldName, reads);
      if (!captured) return undefined;
      const fp = captured.target.fingerprint;
      if (fp) captured.target.fingerprint = redactFingerprint(redactFingerprint(fp, this.redactor), vault);
      // A locator that names the element by a vault value (a signed-in user's name on a button)
      // is not kept: the flow and the action cache never hold one, nor a name that shows one.
      captured.target.locators = captured.target.locators.filter((l) => !shows(l.selector));
      if (captured.target.description && shows(captured.target.description)) delete captured.target.description;
      if (captured.label && shows(captured.label)) delete captured.label;
      // A selector the agent wrote (a repeated step from a batch or a shell): the element it
      // finds now must be the one the cache saw an action work on under that selector.
      const known = REF.test(value) ? undefined : this.cache.get(page.url(), value);
      if (known && captured.target.fingerprint) {
        const diffs = differences(known, captured.target.fingerprint);
        this.cache.count(page.url(), value, diffs.length === 0);
        if (diffs.length) refused = refusal(value, diffs);
      }
      step.targets ??= {};
      step.targets[path] = captured.target;
      const named = fieldName && !shows(fieldName) ? fieldName : undefined;
      infos[path] = { ...(captured.info ? { info: captured.info } : {}), label: named ?? captured.label };
    }
    // Drop the emptied target keys so the step's args are only what replay passes again.
    for (const path of paths) {
      const keys = path.split(".");
      const holder = keys.length > 1 ? getPath(step.args, keys.slice(0, -1).join(".")) : step.args;
      if (holder && typeof holder === "object") delete (holder as Record<string, unknown>)[keys[keys.length - 1]!];
    }
    const typed = (path: string, value: unknown, at: string) => {
      if (typeof value !== "string") return;
      const meta = infos[at];
      // A field found but not read (a busy page, a frame torn down) may be a secret one: no default.
      const sensitive = !meta?.info || secretField(meta.info) || this.secretValue(value, vault);
      slots.push({
        path,
        value,
        sensitive,
        ...(meta?.label ? { label: meta.label } : {}),
        ...(step.targets?.[at]?.description ? { description: step.targets[at]!.description } : {}),
      });
    };
    if (tool === "browser_type") typed("text", args.text, "target");
    // A key into a secret field, or into a focused field that could not be read, may be part of a
    // code: no default, as a typed value.
    if (tool === "browser_press_key" && page && writesText(args.key)) {
      // The check's walk of the focus, within the call's time: no frame off the focus is read.
      const field = await focusedField(page, reads.deadline(DEFAULT_ACTION_TIMEOUT_MS));
      if (field === "unread" || (field !== "none" && secretField(field)))
        slots.push({ path: "key", value: args.key as string, sensitive: true, label: "key" });
    }
    if (tool === "browser_handle_dialog" && typeof args.promptText === "string") {
      slots.push({
        path: "promptText",
        value: args.promptText,
        sensitive: this.secretValue(args.promptText, vault),
        label: "prompt",
      });
    }
    if (tool === "browser_fill_form" && Array.isArray(args.fields)) {
      (args.fields as { type?: string; value?: unknown }[]).forEach((f, i) => {
        // A checkbox or radio value is "true" or "false": part of the flow, not a parameter.
        if (f.type === "checkbox" || f.type === "radio") return;
        typed(`fields.${i}.value`, f.value, `fields.${i}.target`);
      });
    }
    const url = page ? savedPageUrl(page.url(), this.redactor, vault) : undefined;
    if (url) step.url = url;
    return { step, slots, ...(verificationOnly ? { verificationOnly: true } : {}), ...(refused ? { refused } : {}) };
  }

  /** Keeps a captured step after its tool worked, and what each of its targets was. */
  commit(pending: PendingStep): void {
    if (!this.active) return;
    if (pending.verificationOnly) {
      if (this.verification && this.readChecks < MAX_FLOW_STEPS)
        this.verification.push({ step: pending.step, number: ++this.readChecks, readCheck: true });
      return;
    }
    for (const target of Object.values(pending.step.targets ?? {}))
      if (target.fingerprint)
        // A CSS path also under its plain form: the selector an agent or a shell writes again.
        this.cache.remember(
          target.fingerprint,
          target.locators.flatMap((l) =>
            l.kind === "css" && l.selector.startsWith("css=") ? [l.selector, l.selector.slice(4)] : [l.selector],
          ),
        );
    if (this.named?.add(pending)) this.verification?.push({ step: pending.step, number: this.named.steps.length });
    if (this.autoFlows()) this.commitAuto(pending);
  }

  /** A turno tool as a step: `browser_login` (site and method) or `browser_replay` (its flow and parameters). */
  async record(
    tool: "browser_login" | "browser_replay",
    args: Record<string, unknown>,
    slots: Slot[] = [],
  ): Promise<void> {
    if (!this.active) return;
    const vault = slots.length ? await this.vaultValues() : VaultValues.none;
    const kept = slots.map((s) => (!s.sensitive && this.secretValue(s.value, vault) ? { ...s, sensitive: true } : s));
    this.commit({ step: { tool, args: structuredClone(args) }, slots: kept });
  }

  private commitAuto(pending: PendingStep): void {
    if (!this.auto) {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      this.auto = new Draft(`${AUTO_PREFIX}${stamp}`, "recorded by the identity (record.flows)");
    }
    if (!this.auto.add(pending)) return;
    const { id, env } = this.identity;
    const first = this.auto.steps.length === 1;
    // The flow as it is now, written after the call's result (`write-queue.ts`): a full disk must
    // not break a tool call.
    try {
      writeFlowLater(id, this.auto.flow(id), env, first ? () => rotateAutoFlows(id, KEEP_AUTO_FLOWS, env) : undefined);
    } catch {
      /* a flow that does not validate is not written, as before */
    }
  }
}

function recordSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_record",
    title: "Record browser actions as a flow",
    description: [
      "Record the browser actions of this session as a named flow that browser_replay can run again later without working the page out.",
      "action start begins recording (name required); every browser action that works from then on is kept: navigate, click, type, fill_form, select_option, press_key, hover, drag, tabs, wait_for, browser_login (the site and the method it signed in with) and browser_replay.",
      "action stop saves the flow; list in sensitive the parameters whose values must not be kept (password fields, one-time codes and vault sign-ins are never kept anyway). action cancel drops it; action status says what is recording.",
      "Typed text becomes a parameter of the flow, with what you typed as its default unless it is sensitive.",
    ].join(" "),
    inputSchema: z.object({
      action: z.string().describe('"start", "stop", "cancel" or "status"'),
      name: z
        .string()
        .optional()
        .describe("The flow name for start: lowercase letters, digits, - and _ (for example submit-timesheet)"),
      description: z.string().optional().describe("What the flow does, for start or stop"),
      sensitive: z.array(z.string()).optional().describe("For stop: parameter names whose values must not be saved"),
      overwrite: z.boolean().optional().describe("For start: replace a saved flow of the same name"),
    }),
    type: "action",
  };
}

/** `browser_record`. */
export function recordTool(): TurnoTool {
  let built: ToolSchema | undefined;
  return {
    get schema() {
      built ??= recordSchema();
      return built;
    },
    browser: false,
    async handle(ctx, params) {
      const recorder = ctx.recorder;
      if (!recorder)
        throw new FlowError("browser_record needs a browser identity: this server runs without --identity");
      const action = String(params.action);
      const text = (lines: string[]) => ({
        content: [{ type: "text" as const, text: ["### Result", ...lines].join("\n") }],
      });
      if (action === "start") {
        if (typeof params.name !== "string")
          throw new FlowError('action start needs a name, for example "submit-timesheet"');
        recorder.start(params.name, params.description as string | undefined, params.overwrite === true);
        return text([
          `Recording flow "${params.name}". Browser actions that work are kept from now on; call browser_record with action "stop" to save it.`,
        ]);
      }
      if (action === "stop") {
        const { flow, file, verification } = recorder.stop(
          (params.sensitive as string[] | undefined) ?? [],
          params.description as string | undefined,
        );
        const params_ = flow.params.map(
          (p) => `- ${p.name}${p.sensitive ? " (sensitive: not saved, give it at replay)" : ` (default kept)`}`,
        );
        const report =
          verification && ctx.verifyFlow
            ? await ctx.verifyFlow(flow, verification).catch(() => verifySavedFlow(flow, undefined, verification))
            : undefined;
        return text([
          `Saved flow "${flow.name}" with ${flow.steps.length} step${flow.steps.length === 1 ? "" : "s"} to ${file}.`,
          ...flow.steps.map((s, i) => `${i + 1}. ${describeStep(s)}`),
          ...(params_.length ? ["Parameters:", ...params_] : []),
          `Run it again with browser_replay {"flow": "${flow.name}"}.`,
          ...(report ? verificationLines(report) : []),
        ]);
      }
      if (action === "cancel")
        return text([
          recorder.cancel() ? "Dropped the flow being recorded; nothing was saved." : "No flow was being recorded.",
        ]);
      if (action === "status") {
        const r = recorder.recording;
        return text([
          r
            ? `Recording flow "${r.name}": ${r.steps} step${r.steps === 1 ? "" : "s"}, ${r.params} parameter${r.params === 1 ? "" : "s"}${r.full ? " (full: later steps are not kept)" : ""}.`
            : "No named flow is being recorded.",
        ]);
      }
      throw new FlowError(`unknown action "${action}": use start, stop, cancel or status`);
    },
  };
}
