import type { BrowserContext, Frame, Page } from "patchright-core";
import type { SecretStore } from "turno-core/secrets";
import { allowedFor, namedElement } from "./login-passkey.js";
import { recordingReason } from "./login-tool.js";
import { loginIdentity } from "./login.js";
import { names as commandNames } from "./names.js";
import { PasskeyArmTimeout, type PasskeyReport, createPasskeyProbe, passkeyKind } from "./passkey.js";
import type { IdentityPolicy } from "./policy.js";
import { readIdentitySettings } from "./settings.js";
import type { TurnoTool } from "./tools.js";
import { type ToolResult, type ToolSchema, upstream } from "./upstream.js";
import {
  type PasskeyCredential,
  VaultError,
  type VaultSite,
  originAllowed,
  passkeyLabel,
  MAX_PASSKEYS,
  passkeyMachine,
  plainName,
  readCredential,
  rpIdCovers,
  vaultAddPasskey,
  vaultSite,
} from "./vault.js";
import { type CreatedCredential, VaultAuthenticators, protocolLogging } from "./virtual-authenticator.js";

/**
 * Registering a passkey into the vault: Chrome's virtual authenticator goes on a tab of the vault
 * site with no passkey in it, the site's "add a passkey" button is clicked, and the credential
 * the page creates (`WebAuthn.credentialAdded`, its private key included) is stored with the
 * site's credentials. Two ways in:
 *
 * - `browser_passkey_register`, the agent's tool, on a tab where the identity is signed in to the
 *   site already (with its password, say), unless the policy says `passkey.register: "person"`.
 * - `vault passkey add`, the person's command, which opens the identity's Chrome with a window
 *   (`loginIdentity`): the person signs in however they can and adds the passkey there.
 *
 * Only ES256 keys can be stored (what `WebAuthn.addCredential` takes back), so while the
 * authenticator is on, the page's `create` offers it only ES256 (`createPasskeyProbe`'s
 * `onlyAlgorithm`): Chrome's virtual authenticator would otherwise take the relying party's first
 * choice, ML-DSA-44 on some. A site that does not accept ES256 gets `NotSupportedError` and
 * registers nothing. Each passkey records its label (`turno <identity>@<machine>` unless another
 * is given), the machine and the date, so the person can find it on the site's security page and
 * revoke it there.
 */

/** COSE algorithm ES256 (ECDSA P-256 with SHA-256), the only kind the vault keeps. */
const ES256 = -7;
/** How long the page has to start a registration after the click. */
const START_MS = 10_000;
/** After the credential is made: the page sends it to the site before the authenticator goes. */
const GRACE_MS = 1_500;
/** How long the person's window keeps the authenticator on, waiting for them to add a passkey. */
const BY_HAND_MS = 15 * 60_000;

/** The record a created credential becomes, or why the vault cannot keep it. */
function passkeyOf(
  created: CreatedCredential,
  site: VaultSite,
  label: string,
  now = new Date(),
): PasskeyCredential | string {
  const rpId = created.rpId;
  const userName = plainName(created.userName);
  const displayName = plainName(created.userDisplayName);
  if (!rpId || !site.origins.some((o) => rpIdCovers(rpId, new URL(o).hostname)))
    return `it is for ${rpId ?? "an unknown relying party"}, which covers none of the site's origins`;
  return {
    credentialId: created.credentialId,
    rpId,
    privateKey: created.privateKey,
    ...(created.userHandle ? { userHandle: created.userHandle } : {}),
    discoverable: created.isResidentCredential,
    signCount: created.signCount,
    ...(userName ? { userName } : {}),
    ...(displayName ? { displayName } : {}),
    backup: { eligible: false, state: false },
    origin: "registered",
    label,
    machine: passkeyMachine(),
    created: now.toISOString(),
  };
}

/** A label as a passkey keeps it: one line of at most 100 characters. */
function checkLabel(label: string): string {
  const text = label.trim();
  if (!text || text.length > 100 || /[\0\r\n]/.test(text))
    throw new VaultError("the label must be one line of at most 100 characters");
  return text;
}

/**
 * Throws, before anything is registered on the site, when the vault could not keep the new
 * passkey: one with this label is there (revoked ones too) and it is not to be replaced, or the
 * site holds the most passkeys it keeps and none would be replaced. Otherwise the site would hold
 * a passkey the vault refused.
 */
async function checkRoom(
  id: string,
  site: VaultSite,
  label: string,
  replace: boolean,
  how: string,
  options: { env: NodeJS.ProcessEnv; store?: SecretStore },
): Promise<void> {
  const held = (await readCredential(id, site.site, options)).passkeys ?? [];
  const same = held.filter((p) => p.label === label).length;
  if (same && !replace)
    throw new VaultError(
      `"${site.site}" holds a passkey labelled "${label}" already; ${how} to replace it (the old one stays registered on the site until you remove it on its security page)`,
    );
  if (held.length - (replace ? same : 0) >= MAX_PASSKEYS)
    throw new VaultError(
      `"${site.site}" holds ${MAX_PASSKEYS} passkeys already (revoked ones count), the most a site keeps: remove one with ${commandNames().browser} vault passkey rm ${id} ${site.site} --label <label> first`,
    );
}

/** Why the policy or this server keeps the agent from registering, or undefined. */
export function registerRefusal(id: string, site: string, policy: IdentityPolicy | undefined): string | undefined {
  const person = `${commandNames().browser} vault passkey add ${id} ${site}`;
  for (const feature of ["login", "passkey"] as const)
    if (policy?.disabled?.includes(feature))
      return `the identity's policy has "${feature}" in its disabled list: it holds no passkeys`;
  if (policy?.passkey?.register === "person")
    return `the identity's policy sets passkey.register to "person": the person adds the passkey with \`${person}\``;
  if (policy?.passkey?.userVerification === "person")
    return `the identity's policy sets passkey.userVerification to "person", and a registration here would report user verification without one: the person adds the passkey with \`${person}\``;
  const debug = protocolLogging();
  if (debug)
    return `DEBUG turns on ${debug}, which would print the new passkey's private key with the browser protocol: start the server without it`;
  return undefined;
}

function schema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_passkey_register",
    title: "Register a passkey into the vault",
    description: [
      "Add a passkey for a vault site to the account this browser identity is signed in to, and store it in the identity's vault, so browser_login can sign in with it later.",
      "First sign in to the site and open the page where it adds passkeys (its security settings), then pass the ref of its add-a-passkey button.",
      "The key is never shown to you. If the site then asks for a name for the passkey, type the label the result gives.",
      `The person lists and removes stored passkeys with \`${commandNames().browser} vault passkey list|rm\`.`,
    ].join(" "),
    inputSchema: z.object({
      site: z.string().describe("The site key in the vault, for example github"),
      ref: z.string().describe("Ref (from the page snapshot) or selector of the site's add-a-passkey button"),
      label: z
        .string()
        .optional()
        .describe("What the passkey is called in the vault (default: turno <identity>@<machine>)"),
      replace: z
        .boolean()
        .optional()
        .describe("Replace a stored passkey with the same label (one this identity made on this machine before)"),
    }),
    type: "action",
  };
}

function text(lines: string[], isError: boolean, snapshot: ToolResult | undefined): ToolResult {
  return {
    content: [
      { type: "text", text: `${isError ? "### Error" : "### Result"}\n${lines.join("\n")}` },
      ...(snapshot?.content ?? []),
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/** The tool. Its schema is built on first use, so importing the registry does not load the bundle. */
export function passkeyRegisterTool(): TurnoTool {
  let built: ToolSchema | undefined;
  return {
    get schema() {
      built ??= schema();
      return built;
    },
    async handle(ctx, params) {
      const vault = ctx.vault;
      if (!vault)
        throw new VaultError("browser_passkey_register needs a browser identity: this server runs without --identity");
      const { id, env } = vault.identity;
      const siteKey = params.site as string;
      const refusal = registerRefusal(id, siteKey, vault.policy);
      if (refusal) throw new VaultError(`browser_passkey_register cannot run: ${refusal}`);
      if (!vault.authenticators)
        throw new VaultError(
          `browser_passkey_register needs Chrome's virtual authenticator, which ${ctx.engine === "camoufox" ? "Camoufox (Firefox)" : ctx.engine === "lightpanda" ? "read mode" : "this browser"} does not have`,
        );
      const devtools = vault.devtools?.();
      if (devtools) throw new VaultError(`browser_passkey_register is off while you record ${devtools}; stop it first`);
      const recording = recordingReason(ctx.config);
      if (recording)
        throw new VaultError(
          `browser_passkey_register is off while this server records ${recording}; start it without that option`,
        );
      const found = vaultSite(id, siteKey, env);
      if (!found)
        throw new VaultError(
          `"${siteKey}" is not in the vault of identity "${id}"; the person adds it with: ${commandNames().browser} vault add ${id} ${siteKey} --url <sign-in page>`,
        );
      const { site } = found;
      const page = ctx.stock?.currentPage();
      if (!page) throw new VaultError("no page is open; navigate to the site's security page first");
      const allowed = allowedFor(site, vault.policy);
      if (!allowed(page.url()))
        throw new VaultError(
          `this page is not on an origin "${siteKey}" was stored for (${site.origins.join(", ")}); navigate to its security page first`,
        );
      const label = checkLabel((params.label as string | undefined) ?? passkeyLabel(id));
      const replace = params.replace === true;
      const store = { env, ...(vault.store ? { store: vault.store } : {}) };
      await checkRoom(id, site, label, replace, "pass replace: true", store);
      const target = await namedElement(page, params.ref as string, site);
      await vault.beforeFill?.(page);
      const humanized = vault.input && vault.input.levelFor(page) !== "off" ? vault.input : undefined;
      const outcome = await register(page, `${id}/${siteKey}`, vault.authenticators, {
        allowed,
        site,
        redact: (key) => vault.redactor.add(key, `${siteKey} passkey`),
        start: async () => {
          await (humanized ? humanized.wrapLocator(target, page) : target).click({ timeout: 5_000 });
        },
        timeoutMs: undefined,
      });
      const snapshot = async () =>
        page.isClosed() || !ctx.stock ? undefined : await ctx.stock.call("browser_snapshot", {}, { snapshot: true });
      if (outcome.kind !== "created") return text([outcome.message], true, await snapshot());
      const passkey = passkeyOf(outcome.credential, site, label);
      if (typeof passkey === "string")
        return text(
          [`The site registered a passkey the vault cannot keep: ${passkey}. Remove it on the site's security page.`],
          true,
          await snapshot(),
        );
      try {
        await vaultAddPasskey(id, siteKey, passkey, { ...store, replaceLabel: replace });
      } catch (error) {
        return text(
          [
            `The site registered a passkey, but the vault could not store it: ${(error as Error).message}. Remove it on the site's security page.`,
          ],
          true,
          await snapshot(),
        );
      }
      return text(
        [
          `Stored a new passkey for "${siteKey}" (relying party ${passkey.rpId}${passkey.discoverable ? "" : ", not discoverable: browser_login fills the username first"}) in the vault of identity "${id}", labelled "${label}".`,
          `If the site asks for a name for the passkey, type: ${label}`,
          "browser_login signs in with it from now on (method auto or passkey).",
        ],
        false,
        await snapshot(),
      );
    },
  };
}

type Registration =
  | { kind: "created"; credential: CreatedCredential }
  /**
   * `why`: the site offers no ES256 key (a retry is refused again), the site's own registration
   * failed, the tab left the site, or the authenticator went (its time ran out, say).
   */
  | { kind: "failed"; message: string; why: "unsupported" | "error" | "left" | "gone" };

/**
 * One registration on `page`: the authenticator goes on with no passkey, `start` makes the page
 * ask (a click), and the first credential it creates comes back. The key joins the redactor at once.
 *
 * The ES256 wrapper goes on every frame of the site's origins the registration can come from: the
 * tab's frames, frames attached or loaded later, and the popups the tab opens (which get an
 * authenticator of their own). Only `publicKey` requests count: a password or federated
 * credential request in between is not a registration.
 */
async function register(
  page: Page,
  key: string,
  authenticators: VaultAuthenticators,
  o: {
    allowed: (url: string) => boolean;
    site: VaultSite;
    redact(privateKey: string): void;
    start(): Promise<void>;
    timeoutMs: number | undefined;
    /** No click: the person starts it, so no start window applies. */
    waitForPerson?: boolean;
    /**
     * The page asked to sign in with a passkey (a modal `get` with `publicKey`): the authenticator
     * holds none, so Chrome shows nothing. The registration goes on.
     */
    onSignIn?: () => void;
  },
): Promise<Registration> {
  let created: CreatedCredential | undefined;
  const ceremony = await authenticators
    .open(page, key, {
      allowed: o.allowed,
      passkeys: () => [],
      userVerified: true,
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      register: (credential) => {
        o.redact(credential.privateKey);
        created = credential;
      },
    })
    .catch((error: unknown) => {
      throw new VaultError(String((error as Error)?.message ?? error));
    });
  // The creates that are WebAuthn requests: their start says publicKey, their settle does not.
  const asked = new Set<string>();
  const creates: PasskeyReport[] = [];
  const probe = createPasskeyProbe(
    (r) => {
      if (r.op === "get") {
        if (r.phase === "start" && passkeyKind(r) === "modal") o.onSignIn?.();
        return;
      }
      if (r.op !== "create") return;
      if (r.phase === "start" && r.publicKey) asked.add(r.id);
      if (asked.has(r.id)) creates.push(r);
    },
    0,
    ES256,
  );
  // A frame of the site's origins, or an about:blank or srcdoc frame inside one (same origin as
  // its parent, and served by the authenticator too).
  const only = (f: Frame): boolean => {
    const url = f.url();
    if (url === "" || url === "about:blank" || url === "about:srcdoc") {
      const parent = f.parentFrame();
      return parent !== null && only(parent);
    }
    return originAllowed(o.site, url);
  };
  let over = false;
  const disarms = new Map<Page, () => void>();
  // The first arming, before the click, has the action's bound: past it the registration stops. A
  // frame or popup that loads later has no click to hold back: it waits as long as the page takes.
  const arm = async (p: Page, first = false): Promise<void> => {
    if (over || p.isClosed()) return;
    const disarm = await probe.arm(p, only, first ? {} : { ms: Number.POSITIVE_INFINITY }).catch((error: unknown) => {
      if (error instanceof PasskeyArmTimeout) throw error;
      return undefined;
    });
    if (!disarm) return;
    // The latest arming of a page replaces the one before; none outlives the registration.
    disarms.get(p)?.();
    if (over) disarm();
    else disarms.set(p, disarm);
  };
  const offs: (() => void)[] = [];
  const track = async (p: Page, first = false): Promise<void> => {
    const frame = (f: Frame) => {
      if (only(f)) void arm(p);
    };
    const popup = (opened: Page) => void track(opened);
    p.on("framenavigated", frame);
    p.on("frameattached", frame);
    p.on("popup", popup);
    offs.push(() => {
      p.off("framenavigated", frame);
      p.off("frameattached", frame);
      p.off("popup", popup);
    });
    await arm(p, first);
  };
  try {
    const late = await track(page, true).catch((error: Error) => error.message);
    if (late) return { kind: "failed", message: `Nothing was clicked: ${late}. Take a snapshot.`, why: "error" };
    if (ceremony.end)
      return { kind: "failed", message: "The tab left the site before the authenticator was on.", why: "left" };
    await o.start();
    const until = Date.now() + START_MS;
    for (;;) {
      if (created) {
        // The page sends the new credential to the site: give it a moment before the authenticator goes.
        const settled = () => creates.some((r) => r.phase === "settle");
        const end = Date.now() + GRACE_MS;
        while (!settled() && !ceremony.end && Date.now() < end) await ceremony.next(100);
        return { kind: "created", credential: created };
      }
      const failed = creates.find((r) => r.phase === "settle" && !r.ok);
      if (failed?.error === "UnsupportedAlgorithmError")
        return {
          kind: "failed",
          message:
            "The site offers no ES256 (ECDSA P-256) key, the only kind the vault keeps and Chrome can use again: nothing was registered. Use another sign-in method.",
          why: "unsupported",
        };
      if (failed)
        return {
          kind: "failed",
          message: `The site's registration ended with ${/^[A-Z][A-Za-z]{0,60}Error$/.test(failed.error ?? "") ? failed.error : "an error"}: nothing was registered. Take a snapshot.`,
          why: "error",
        };
      if (ceremony.end === "navigated" || ceremony.end === "closed" || page.isClosed())
        return { kind: "failed", message: "The tab left the site before a passkey was registered.", why: "left" };
      if (ceremony.end)
        return {
          kind: "failed",
          message: "No passkey was registered before the authenticator went away.",
          why: "gone",
        };
      if (!o.waitForPerson && !creates.length && Date.now() > until)
        return {
          kind: "failed",
          message:
            "The page did not ask to create a passkey. Take a snapshot and pass the ref of the button that adds one.",
          why: "gone",
        };
      await ceremony.next(150);
    }
  } finally {
    over = true;
    for (const off of offs) off();
    for (const disarm of disarms.values()) disarm();
    await ceremony.close("done");
  }
}

/** Said once when the page of a `vault passkey add` window asks to sign in with a passkey. */
const PASSKEY_SIGN_IN_HERE =
  "The page asked to sign in with a passkey, but this window only adds one: sign in another way (for example with the password), then open the site's security settings and add a passkey there. The window does not show a passkey dialog; the passkey is stored when the site creates it.";

/** What `vault passkey add` did. */
export interface PasskeyByHand {
  /** The stored passkey's label and relying party, or undefined when none was registered. */
  stored?: { label: string; rpId: string; discoverable: boolean };
  /** Why nothing was stored, when the window closed without a passkey or the vault refused it. */
  problem?: string;
}

/**
 * `vault passkey add`: the identity's Chrome with a window on the site (`loginIdentity`), the
 * virtual authenticator on each tab of the site's origins in turn; the person signs in and adds a
 * passkey on the site's security page, and the first one made is stored. The window closes once
 * it is stored. `force` replaces a passkey with the same label.
 */
export async function vaultPasskeyAdd(
  id: string,
  siteKey: string,
  options: {
    env?: NodeJS.ProcessEnv;
    store?: SecretStore;
    url?: string;
    label?: string;
    force?: boolean;
    /** Told when the site's registration fails while the window stays open (the person can try again). */
    onProblem?: (message: string) => void;
  } = {},
): Promise<PasskeyByHand> {
  const env = options.env ?? process.env;
  const found = vaultSite(id, siteKey, env);
  if (!found)
    throw new VaultError(
      `"${siteKey}" is not in the vault of identity "${id}"; add the site first with ${commandNames().browser} vault add ${id} ${siteKey} --url <sign-in page>`,
    );
  const { site } = found;
  const policy = readIdentitySettings(id, env)?.policy;
  for (const feature of ["login", "passkey"] as const)
    if (policy?.disabled?.includes(feature))
      throw new VaultError(`identity "${id}" has "${feature}" in its policy's disabled list: it holds no passkeys`);
  const debug = protocolLogging(env);
  if (debug) throw new VaultError(`DEBUG turns on ${debug}, which would print the new passkey's private key: unset it`);
  if (options.url && !originAllowed(site, options.url))
    throw new VaultError(`${options.url} is not on an origin of "${siteKey}" (${site.origins.join(", ")})`);
  const label = checkLabel(options.label ?? passkeyLabel(id));
  const store = { env, ...(options.store ? { store: options.store } : {}) };
  await checkRoom(id, site, label, options.force === true, "pass --force", store);
  const allowed = allowedFor(site, policy);
  const result: PasskeyByHand = {};
  await loginIdentity(id, {
    env,
    url: options.url ?? site.origins[0]!,
    onContext: (ctx: BrowserContext) => {
      const authenticators = new VaultAuthenticators(ctx);
      let done = false;
      let toldSignIn = false;
      const signIn = () => {
        if (toldSignIn) return;
        toldSignIn = true;
        options.onProblem?.(PASSKEY_SIGN_IN_HERE);
      };
      const offer = (page: Page) => {
        if (done || page.isClosed() || !allowed(page.url()) || authenticators.active) return;
        void register(page, `${id}/${siteKey}`, authenticators, {
          allowed,
          site,
          redact: () => {},
          start: async () => {},
          timeoutMs: BY_HAND_MS,
          waitForPerson: true,
          onSignIn: signIn,
        })
          .then(async (outcome) => {
            if (done) return;
            if (outcome.kind !== "created") {
              // Leaving the site is the person moving around: the next page of the site gets the
              // authenticator when it loads, and the terminal is not told about each one.
              if (outcome.why === "left") return;
              if (outcome.why === "unsupported") {
                // A second try would be refused again: say why and close the window.
                options.onProblem?.(outcome.message);
                result.problem = "the site offers no ES256 (ECDSA P-256) key, the only kind the vault keeps";
                done = true;
                await ctx.close().catch(() => {});
                return;
              }
              // The authenticator goes back on at once, so a second try does not reach Chrome's own passkey prompt.
              options.onProblem?.(
                outcome.message
                  .replace(/ Take a snapshot\.$/, "")
                  .concat(" The authenticator is on again: try again in the window."),
              );
              offer(page);
              return;
            }
            done = true;
            const passkey = passkeyOf(outcome.credential, site, label);
            if (typeof passkey === "string") result.problem = passkey;
            else {
              try {
                await vaultAddPasskey(id, siteKey, passkey, { ...store, replaceLabel: options.force === true });
                result.stored = { label, rpId: passkey.rpId, discoverable: passkey.discoverable };
              } catch (error) {
                result.problem = (error as Error).message;
              }
            }
            await ctx.close().catch(() => {});
          })
          .catch(() => {});
      };
      const watch = (page: Page) => {
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame()) offer(page);
        });
      };
      ctx.pages().forEach(watch);
      ctx.on("page", watch);
    },
  });
  if (!result.stored && !result.problem) result.problem = "the window closed before a passkey was added";
  return result;
}
