import type { Frame, Locator, Page } from "patchright-core";
import { type PasskeyReport, createPasskeyProbe } from "./passkey.js";
import { type IdentityPolicy, hostPatterns, navigationVerdict } from "./policy.js";
import type { ToolResult } from "./upstream.js";
import {
  type CeremonyEnd,
  type VaultAuthenticators,
  allowedHosts,
  passkeysFor,
  protocolLogging,
} from "./virtual-authenticator.js";
import {
  type Credential,
  type PasskeyCredential,
  VaultError,
  type VaultSite,
  originAllowed,
  vaultPasskeysNow,
  vaultUpdatePasskey,
} from "./vault.js";

/**
 * `browser_login` with a passkey from the vault: the site's passkeys go to Chrome's virtual
 * authenticator on the current tab for one ceremony (`virtual-authenticator.ts`), the tool starts
 * the ceremony the way the page offers it, and the authenticator goes away when it settles. The
 * model never sees a key: the result says which passkey signed in, by its label, or the error's
 * name.
 *
 * How the ceremony starts, in this order:
 *
 * - the element the model names with `ref` (the page's passkey button), clicked;
 * - a button or link whose accessible name reads like a passkey sign-in (`PASSKEY_NAMES`);
 * - passkey autofill (a field with `autocomplete` holding `webauthn`, when a stored passkey is
 *   discoverable): the page asked on load, before the authenticator was there, so the tab is
 *   reloaded and the page asks again, which the authenticator answers. Only a page that came
 *   from a GET is reloaded: reloading one that came from a form would send the form again;
 * - a passkey that is not discoverable needs the username first: it is filled (and, with no
 *   passkey button, submitted), as the password sign-in does.
 *
 * With nothing of that, the tool says so and asks the model for the button's ref. With
 * `"autoSubmit": false` or `vault submit confirm`, it clicks only what the model names.
 */

/** Accessible names of passkey sign-in buttons, lowercased: kept short on purpose. */
const PASSKEY_NAMES = [
  "passkey",
  "llave de acceso",
  "clave de acceso",
  "clé d'accès",
  "security key",
  "use your device",
];
const PASSKEY_NAME = new RegExp(PASSKEY_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

/** How long the page has to start a ceremony after the tool started it. */
const START_MS = 10_000;
/** After a username step: how long the next page has to ask on its own before a button is looked for. */
const AFTER_USERNAME_MS = 3_000;
/** After a sign-in: the redirect that usually follows, before the authenticator goes. */
const GRACE_MS = 1_500;

const PASSKEY_SIGNED_IN = "Signed in with the stored passkey";

/** The results of sign-ins that used a stored passkey. */
const passkeySignIns = new WeakSet<object>();
/** Every result of the passkey path (`signInWithPasskey`, `rpMismatch`), whatever its outcome. */
const passkeyResults = new WeakSet<object>();

/**
 * The method a recording keeps for a `browser_login` that succeeded: `passkey` when it signed in
 * with a stored passkey, none when it went down the passkey path without using one (the person
 * or the page went elsewhere: `auto` at replay), and `password` otherwise.
 */
export function recordedLoginMethod(result: object): "passkey" | "password" | undefined {
  if (passkeySignIns.has(result)) return "passkey";
  return passkeyResults.has(result) ? undefined : "password";
}

/** Why a passkey cannot be used in this server now, or undefined. */
export function passkeyUnavailable(
  authenticators: VaultAuthenticators | undefined,
  policy: IdentityPolicy | undefined,
  engine: string | undefined,
): string | undefined {
  if (policy?.disabled?.includes("passkey"))
    return 'the identity\'s policy has "passkey" in its disabled list: sign in with method "password"';
  if (policy?.passkey?.userVerification === "person")
    return 'the identity\'s policy sets passkey.userVerification to "person", and browser_login does not ask the person to approve a passkey: sign in with method "password", or ask the person (browser_request_human)';
  if (!authenticators)
    return `passkeys need Chrome's virtual authenticator, which ${engine === "camoufox" ? "Camoufox (Firefox)" : engine === "lightpanda" ? "read mode" : "this browser"} does not have: sign in with method "password"`;
  const debug = protocolLogging();
  if (debug)
    return `DEBUG turns on ${debug}, which would print the passkey's private key with the browser protocol: start the server without it, or sign in with method "password"`;
  return undefined;
}

/** What the passkey sign-in needs from `browser_login`. */
export interface PasskeySignIn {
  page: Page;
  siteKey: string;
  site: VaultSite;
  identity: string;
  credential: Credential;
  authenticators: VaultAuthenticators;
  policy: IdentityPolicy | undefined;
  /** The tool may start the ceremony itself; false: only through `ref`. */
  submits: boolean;
  ref: string | undefined;
  /** After a reload: what finds the element `ref` named again (`pagePending`). */
  reloaded?: Mark;
  usernameField: string | undefined;
  /** Hides a value from every later result. */
  redact(value: string, label: string): void;
  /** The page holds a vault value: the script tools are refused on it until it navigates. */
  hold(page: Page): void;
  /** Before a key goes to Chrome: a recording saves its trace and holds the page. */
  beforeFill?: (page: Page) => Promise<void>;
  /** The field or element, typed or clicked as a person would when humanize is on. */
  human(locator: Locator): Locator;
  env: NodeJS.ProcessEnv;
  json: boolean;
  /** The page snapshot to append. */
  snapshot(): Promise<ToolResult | undefined>;
  /**
   * Under consent: the page's own passkey request still pending, and how its document came
   * ("GET" reloads safely); undefined when none is pending.
   */
  pagePending?: () => Promise<{ method: string | undefined } | undefined>;
}

/** What finds an element again after a reload: its role and accessible name, its frame and its path. */
interface Mark {
  role: string;
  name: string;
  frameUrl: string;
  path: string;
}

/** The role and accessible name Chrome gives an element (its aria snapshot), or undefined. */
async function roleOf(target: Locator): Promise<{ role: string; name: string } | undefined> {
  const line = (await target.ariaSnapshot({ timeout: 5_000 }).catch(() => "")).split("\n")[0] ?? "";
  const m = /^- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?/.exec(line);
  return m ? { role: m[1]!, name: m[2] ? (JSON.parse(`"${m[2]}"`) as string) : "" } : undefined;
}

/** How many elements of the site's frames have this role and name. */
async function sameRole(frames: Frame[], m: { role: string; name: string }): Promise<number> {
  type Role = Parameters<Frame["getByRole"]>[0];
  const counts = await Promise.all(
    frames.map((f) => f.getByRole(m.role as Role, { name: m.name, exact: true }).count()),
  );
  return counts.reduce((a, b) => a + b, 0);
}

/** The mark of the element `target` names, when its role and name are its own on the site's frames. */
async function markOf(target: Locator, frames: Frame[]): Promise<Mark | undefined> {
  // A CSS path from the document's root, none inside a shadow root; read before the aria snapshot,
  // which makes the snapshot's refs stale.
  const { path, frameUrl } = await target.evaluate((el) => {
    const parts: string[] = [];
    for (let e: Element | null = el; e?.parentElement; e = e.parentElement) {
      const same = Array.from(e.parentElement.children).filter((c) => c.tagName === e?.tagName);
      parts.unshift(`${e.tagName.toLowerCase()}:nth-of-type(${same.indexOf(e) + 1})`);
    }
    const shadowed = el.getRootNode() !== el.ownerDocument;
    return { path: shadowed ? "" : `html > ${parts.join(" > ")}`, frameUrl: el.ownerDocument.location.href };
  });
  const [frame, ...more] = frames.filter((f) => f.url() === frameUrl);
  if (!path || !frame || more.length) return undefined;
  const role = await roleOf(frame.locator(path));
  if (!role?.name || (await sameRole(frames, role)) !== 1) return undefined;
  return { ...role, frameUrl, path };
}

/** The element of `mark` in the reloaded page: the same frame, path, role and name, and the only one. */
async function findMark(frames: Frame[], mark: Mark): Promise<Locator | undefined> {
  const [frame, ...more] = frames.filter((f) => f.url() === mark.frameUrl);
  if (!frame || more.length) return undefined;
  const target = frame.locator(mark.path);
  await target
    .first()
    .waitFor({ state: "attached", timeout: 5_000 })
    .catch(() => {});
  if ((await target.count()) !== 1) return undefined;
  const role = await roleOf(target);
  if (role?.role !== mark.role || role.name !== mark.name || (await sameRole(frames, mark)) !== 1) return undefined;
  return target;
}

/** The result line of a sign-in that first reloaded the page to end its own request. */
const RELOADED = "Reloaded the page to end its pending passkey request";

/** The passkeys of the site a tab may use now: their relying party covers a frame of its origins. */
export function usablePasskeys(
  page: Page,
  site: VaultSite,
  credential: Credential,
  policy?: IdentityPolicy,
): PasskeyCredential[] {
  return passkeysFor(credential.passkeys ?? [], allowedHosts(page, allowedFor(site, policy)));
}

/** True when the authenticator may serve a page at `url`: an origin of the site, allowed by the policy. */
export function allowedFor(site: VaultSite, policy: IdentityPolicy | undefined): (url: string) => boolean {
  const patterns = hostPatterns(policy);
  return (url) => originAllowed(site, url) && (!patterns || navigationVerdict(patterns, url).allowed === true);
}

/** The frames of the tab on the site's origins, the top-level page first. */
function siteFrames(page: Page, site: VaultSite): Frame[] {
  return page.frames().filter((f) => originAllowed(site, f.url()));
}

async function firstVisible(frames: Frame[], find: (f: Frame) => Locator): Promise<Locator | undefined> {
  for (const frame of frames) {
    const locator = find(frame).filter({ visible: true }).first();
    if ((await locator.count().catch(() => 0)) > 0) return locator;
  }
  return undefined;
}

const autofillField = (frames: Frame[]) => firstVisible(frames, (f) => f.locator('input[autocomplete~="webauthn" i]'));
const passkeyButton = (frames: Frame[]) =>
  firstVisible(frames, (f) =>
    f.getByRole("button", { name: PASSKEY_NAME }).or(f.getByRole("link", { name: PASSKEY_NAME })),
  );

const USERNAME = [
  'input[autocomplete~="username" i]',
  'input[type="email"]',
  'input[name*="user" i]',
  'input[id*="user" i]',
  'input[name*="email" i]',
  'input[id*="email" i]',
  'input[name*="login" i]',
  'input[name="identifier" i]',
]
  .map((s) => `${s}:not([type="password"]):not([type="hidden"])`)
  .join(", ");

/** True when the page offers a passkey sign-in the tool can start without a ref. */
export async function offersPasskey(
  page: Page,
  site: VaultSite,
  usable: readonly PasskeyCredential[],
  authenticators: VaultAuthenticators,
): Promise<boolean> {
  const frames = siteFrames(page, site);
  if ((await passkeyButton(frames)) !== undefined) return true;
  return autofillReady(page, usable, authenticators) && (await autofillField(frames)) !== undefined;
}

/** Passkey autofill can be used: a stored passkey is discoverable, and a reload sends no form again. */
function autofillReady(page: Page, usable: readonly PasskeyCredential[], authenticators: VaultAuthenticators): boolean {
  return usable.some((p) => p.discoverable) && authenticators.loadedByGet(page);
}

/** An element the model named, on one of the site's origins. */
export async function namedElement(page: Page, target: string, site: VaultSite): Promise<Locator> {
  const locator = (/^(f\d+)?e\d+$/.test(target) ? page.getByRef(target) : page.locator(target)).first();
  const origin = await locator
    .evaluate((el) => el.ownerDocument.location.origin, undefined, { timeout: 2_000 })
    .catch(() => undefined);
  if (!origin) throw new VaultError(`${target} is not on the page; take a new snapshot`);
  if (!site.origins.includes(origin))
    throw new VaultError(
      `${target} is in a frame of ${origin}, not one of the site's origins (${site.origins.join(", ")})`,
    );
  return locator;
}

type Outcome =
  | { kind: "used"; credentialId: string }
  /** `error`: the name of the page's error, or `timeout`; `detail`: what went wrong before it. */
  | { kind: "failed"; error: string; detail?: string }
  | { kind: "left" };

const HINTS: Record<string, string> = {
  NotAllowedError:
    'The page refused it, or none of the stored passkeys is one it asked for. Sign in with method "password", or ask the person (browser_request_human).',
  InvalidStateError: 'The page and the stored passkey disagree about the account. Sign in with method "password".',
  SecurityError: 'The page asked for a relying party its own address does not cover. Sign in with method "password".',
  AbortError: "The page withdrew the request. Take a snapshot and try again.",
  timeout:
    'The page did not ask for a passkey. Take a snapshot and pass the ref of its passkey button as ref, or sign in with method "password".',
};

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "this page";
  }
}

/**
 * The tool's result on the passkey path: text, or JSON with `turno.passkey` (`used`,
 * `failed: <name>` or `left`). Marked for `recordedLoginMethod`.
 */
export function passkeyResult(
  lines: string[],
  passkey: string,
  isError: boolean,
  json: boolean,
  snapshot: ToolResult | undefined,
): ToolResult {
  const text = lines.join("\n");
  const done = (r: ToolResult) => {
    passkeyResults.add(r);
    if (passkey === "used" && !isError) passkeySignIns.add(r);
    return r;
  };
  const first = json
    ? JSON.stringify(
        isError ? { isError: true, error: text, turno: { passkey } } : { result: text, turno: { passkey } },
        null,
        2,
      )
    : `${isError ? "### Error" : "### Result"}\n${text}`;
  return done({
    content: [{ type: "text", text: first }, ...(snapshot?.content ?? [])],
    ...(isError ? { isError: true } : {}),
  });
}

/** A sign-in that never reached the authenticator: the stored passkeys are for other relying parties. */
export function rpMismatch(o: Pick<PasskeySignIn, "page" | "siteKey" | "credential" | "site" | "json">): ToolResult {
  const rps = [...new Set((o.credential.passkeys ?? []).filter((p) => !p.revoked).map((p) => p.rpId))];
  const hosts = [...new Set(siteFrames(o.page, o.site).map((f) => new URL(f.url()).hostname))];
  const lines = rps.length
    ? [
        `The passkeys of "${o.siteKey}" are for ${rps.join(", ")}, which covers no page of the site on this tab (${hosts.join(", ") || origin(o.page.url())}): nothing was given to the browser.`,
        'Navigate to the sign-in page of that relying party, or sign in with method "password".',
      ]
    : [`"${o.siteKey}" holds no passkey it still offers. Sign in with method "password", or ask the person.`];
  return passkeyResult(
    lines,
    rps.length ? "failed: rp mismatch" : "failed: no matching credential",
    true,
    o.json,
    undefined,
  );
}

/** Signs in with a stored passkey; throws a VaultError when it cannot start. */
export async function signInWithPasskey(o: PasskeySignIn, usable: PasskeyCredential[]): Promise<ToolResult> {
  const { page, site, siteKey } = o;
  // Chrome answers no second request while the page's own waits: a reload ends it, only for a
  // document a GET loaded (a POST would be sent again) and that stays on the site.
  const pending = await o.pagePending?.();
  let reloaded = false;
  if (pending) {
    if (pending.method !== "GET")
      throw new VaultError(
        "this page still waits on its own passkey request, and reloading it could send a form again: navigate to the sign-in page yourself, then call browser_login again",
      );
    const mark = o.ref ? await markOf(await namedElement(page, o.ref, site), siteFrames(page, site)) : undefined;
    if (o.ref && !mark)
      throw new VaultError(
        `this page still waits on its own passkey request, and ${o.ref} has no accessible name of its own to find it again after a reload: navigate to the sign-in page yourself, then call browser_login again`,
      );
    await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
    if (!originAllowed(site, page.url()))
      throw new VaultError(
        `the reload ended its passkey request but left the site (${origin(page.url())}); nothing was filled`,
      );
    reloaded = true;
    if (mark) o = { ...o, ref: undefined, reloaded: mark };
  }
  const frames = siteFrames(page, site);
  const username = o.credential.username ?? usable.find((p) => !p.discoverable)?.userName;

  // How the ceremony starts, decided before anything goes to the browser.
  let trigger:
    | { kind: "ref"; target: Locator }
    | { kind: "button"; target: Locator }
    | { kind: "autofill" }
    | { kind: "username"; field: Locator };
  // A passkey that is not discoverable: the site finds it from the username, typed first.
  const usernameField = async () =>
    username === undefined
      ? undefined
      : o.usernameField
        ? await namedElement(page, o.usernameField, site)
        : await firstVisible(frames, (f) => f.locator(USERNAME));
  let fill: Locator | undefined;
  if (o.reloaded) {
    // The ref named an element of the document before the reload: the same one, found again.
    const target = await findMark(frames, o.reloaded);
    if (!target)
      throw new VaultError(
        `reloaded the page to end its pending passkey request, and found no single ${o.reloaded.role} "${o.reloaded.name}" in the same place again; nothing was clicked: take a snapshot and pass the new ref`,
      );
    trigger = { kind: "ref", target };
    fill = await usernameField();
  } else if (o.ref) {
    trigger = { kind: "ref", target: await namedElement(page, o.ref, site) };
    fill = await usernameField();
  } else if (!o.submits)
    throw new VaultError(
      "this identity does not let browser_login start a sign-in by itself: take a snapshot and pass the ref of the page's passkey button as ref",
    );
  else {
    const button = await passkeyButton(frames);
    if (button) {
      fill = await usernameField();
      trigger = { kind: "button", target: button };
    } else if (autofillReady(page, usable, o.authenticators) && (await autofillField(frames)))
      trigger = { kind: "autofill" };
    else {
      fill = await usernameField();
      if (fill) trigger = { kind: "username", field: fill };
      else
        throw new VaultError(
          `found no passkey button on ${origin(page.url())}; take a snapshot and pass the ref of the page's passkey button as ref`,
        );
    }
  }

  await o.beforeFill?.(page);
  // Redact first: from here on no result or error of this server shows a key.
  for (const p of usable) o.redact(p.privateKey, `${siteKey} passkey`);
  if (fill && username) {
    o.redact(username, `${siteKey} username`);
    o.hold(page);
  }

  // What the ceremony changes goes to the vault's index at once, before the next ceremony of the
  // site can start: never to the secret store item.
  const store = { env: o.env };
  const ids = new Set(usable.map((p) => p.credentialId));
  const revoked: string[] = [];
  let lostCount = false;
  const record = (id: string, use: Parameters<typeof vaultUpdatePasskey>[3]) => {
    if (!ids.has(id)) return;
    let kept = false;
    try {
      kept = vaultUpdatePasskey(o.identity, siteKey, id, use, store);
    } catch {
      kept = false;
    }
    // False: the index has no entry for it (changed meanwhile), so the count is not kept either.
    if (!kept && use.signCount !== undefined) lostCount = true;
  };
  const labelOf = (id: string) => usable.find((p) => p.credentialId === id)?.label ?? "a passkey";
  const ceremony = await o.authenticators
    .open(page, `${o.identity}/${siteKey}`, {
      allowed: allowedFor(site, o.policy),
      // Read again under the ceremony's lock: the sign count another sign-in stored meanwhile.
      passkeys: () => vaultPasskeysNow(o.identity, siteKey, usable, o.env),
      userVerified: true,
      events: {
        asserted: (id, signCount) => record(id, { signCount, lastUsed: new Date().toISOString() }),
        deleted: (id) => {
          if (!ids.has(id)) return;
          revoked.push(labelOf(id));
          record(id, { revoked: true });
        },
        updated: (id, userName, displayName) =>
          record(id, {
            ...(userName !== undefined ? { userName } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
          }),
      },
    })
    .catch((error: unknown) => {
      throw new VaultError(String((error as Error)?.message ?? error));
    });

  // The page's own report of how its request settled: the error's name, which no event carries.
  const reports: PasskeyReport[] = [];
  const probe = createPasskeyProbe((r) => reports.push(r), 0);
  let disarm: (() => void) | undefined;
  const arm = async () => {
    disarm?.();
    disarm = await probe.arm(page, (f) => originAllowed(site, f.url())).catch(() => undefined);
  };
  let outcome: Outcome;
  try {
    // The tab left the site while the authenticator went on: nothing is clicked or filled on
    // the page it went to.
    if (ceremony.end) outcome = { kind: "left" };
    else {
      await arm();
      // What the ceremony saw before the trigger: a sign-in may land while the trigger still runs.
      let mark = { seen: ceremony.assertions.length, from: reports.length };
      const click = async (target: Locator) => {
        if (fill && username) await o.human(fill).fill(username, { timeout: 5_000 });
        await o.human(target).click({ timeout: 5_000 });
      };
      if (trigger.kind === "ref" || trigger.kind === "button") await click(trigger.target);
      else if (trigger.kind === "autofill") {
        // The page asked on load, before the authenticator: it asks again on a reload.
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await arm();
        await autofillField(siteFrames(page, site)).then((f) => f?.focus({ timeout: 2_000 }).catch(() => {}));
      } else {
        await o.human(trigger.field).fill(username!, { timeout: 5_000 });
        await o.human(trigger.field).press("Enter", { timeout: 5_000 });
      }
      if (trigger.kind !== "username") outcome = await settle(page, ceremony, reports, mark, START_MS);
      else {
        outcome = await settle(page, ceremony, reports, mark, AFTER_USERNAME_MS);
        if (outcome.kind === "failed" && outcome.error === "timeout") {
          // The next step of the sign-in shows a passkey button instead of asking on its own.
          const button = await passkeyButton(siteFrames(page, site));
          if (button) {
            await arm();
            mark = { seen: ceremony.assertions.length, from: reports.length };
            await o.human(button).click({ timeout: 5_000 });
          }
          outcome = await settle(page, ceremony, reports, mark, START_MS - (button ? 0 : AFTER_USERNAME_MS));
        }
      }
      if (outcome.kind === "used") {
        await page.waitForLoadState("domcontentloaded", { timeout: GRACE_MS }).catch(() => {});
        await ceremony.next(GRACE_MS);
      }
    }
  } catch (error) {
    outcome = ceremony.assertions[0]
      ? { kind: "used", credentialId: ceremony.assertions[0].credentialId }
      : { kind: "failed", error: "Error", detail: firstLine(error) };
  } finally {
    disarm?.();
    await ceremony.close("done");
  }

  const at = origin(page.isClosed() ? "" : page.url());
  const lines: string[] = [];
  let passkey: string;
  let isError = false;
  if (reloaded)
    lines.push(
      `${RELOADED}${outcome.kind === "used" ? ", then signed in from the vault." : "; the sign-in did not go through."}`,
    );
  if (outcome.kind === "used") {
    passkey = "used";
    lines.push(
      `${PASSKEY_SIGNED_IN} "${labelOf(outcome.credentialId)}" of "${siteKey}" from the vault of identity "${o.identity}"; the tab is on ${at} now. Check the page below for the result.`,
    );
  } else if (outcome.kind === "left") {
    passkey = "left";
    lines.push(
      `The tab left the site (${at}) before a passkey was used, so the request went with it. Take a snapshot.`,
    );
  } else {
    passkey = `failed: ${outcome.error}`;
    isError = true;
    const why = outcome.detail ? `: ${outcome.detail}` : ` (${outcome.error})`;
    lines.push(
      `The passkey sign-in on ${at} failed${why}. ${HINTS[outcome.error] ?? 'Sign in with method "password", or ask the person.'}`,
    );
  }
  if (fill && username)
    lines.push("The username was filled from the vault; it is hidden as [vault: ...] in every result.");
  if (revoked.length)
    lines.push(
      `The site said it no longer knows the passkey ${revoked.map((r) => `"${r}"`).join(", ")}: it is not offered again. Sign in another way, or ask the person to add a new one.`,
    );
  if (lostCount) lines.push("The new sign count could not be stored in the vault; the next sign-in may be refused.");
  const snapshot = page.isClosed() ? undefined : await o.snapshot();
  return passkeyResult(lines, passkey, isError, o.json, snapshot);
}

/**
 * Waits until a stored passkey signs in, the page's request settles with an error, the tab leaves
 * the site, or nothing asked for a passkey within `startMs`. A request seen starting keeps the wait
 * going until the ceremony's own timeout.
 */
async function settle(
  page: Page,
  ceremony: { assertions: { credentialId: string }[]; end: CeremonyEnd | undefined; next(ms: number): Promise<void> },
  reports: PasskeyReport[],
  { seen, from }: { seen: number; from: number },
  startMs: number,
): Promise<Outcome> {
  const until = Date.now() + startMs;
  for (;;) {
    const asserted = ceremony.assertions[seen];
    if (asserted) return { kind: "used", credentialId: asserted.credentialId };
    const mine = reports.slice(from).filter((r) => r.op === "get");
    const started = new Set(mine.filter((r) => r.phase === "start" && r.publicKey).map((r) => r.id));
    const failed = mine.find((r) => r.phase === "settle" && started.has(r.id) && !r.ok);
    if (failed) return { kind: "failed", error: errorName(failed.error) };
    if (ceremony.end === "navigated" || ceremony.end === "closed" || page.isClosed()) return { kind: "left" };
    if (ceremony.end === "timeout") return { kind: "failed", error: "timeout" };
    // Ended another way (the server stopping): nothing more can sign in.
    if (ceremony.end) return { kind: "failed", error: "Error", detail: "the browser's authenticator went away" };
    if (!started.size && Date.now() > until) return { kind: "failed", error: "timeout" };
    await ceremony.next(150);
  }
}

/** The name of the page's error, which the page controls: a DOMException name, else `Error`. */
function errorName(name: string | undefined): string {
  return name && name.length <= 64 && /^[A-Z][A-Za-z]*Error$/.test(name) ? name : "Error";
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0] ?? "Error";
}
