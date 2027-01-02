import type { ElementHandle, Frame, Locator, Page } from "patchright-core";
import type { SecretStore } from "turno-core/secrets";
import type { IdentityRef } from "./engine.js";
import type { HumanInput } from "./human-input.js";
import type { IdentityPolicy } from "./policy.js";
import { type Redactor, SAVED_AUTOCOMPLETE, type VaultGuard } from "./redact.js";
import { codeFromHelper, codeHelper } from "./code-helper.js";
import { totp, totpSecondsLeft } from "./totp.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";
import {
  type Credential,
  VaultError,
  type VaultSite,
  originAllowed,
  readCredential,
  redactFields,
  vaultSite,
} from "./vault.js";
import { names as commandNames } from "./names.js";
import { offersPasskey, passkeyUnavailable, rpMismatch, signInWithPasskey, usablePasskeys } from "./login-passkey.js";
import { extraFields, fillExtra, nextPassword, refHint, same } from "./login-fields.js";
import type { VaultAuthenticators } from "./virtual-authenticator.js";

/**
 * `browser_login`: fills a site's username, password and current one-time code from
 * the identity's vault into the sign-in form of the current page. The model names the site; it
 * never sees, sends or receives a value:
 *
 * - The page (its main frame) must be on one of the origins the site was stored with, and only
 *   frames of those origins are filled, so a model led to another site cannot spend the
 *   credentials there.
 * - A password goes only into `<input type="password">`; a username and a code only into text
 *   inputs. A field the model names by ref must pass the same check.
 * - Before anything is filled, the values join the host's redactor, so no result or error of
 *   this server shows them from then on, and the page is held by the vault guard, which refuses
 *   the script tools on it until it navigates.
 * - It then submits the form (Enter in the last filled field), unless the identity chose
 *   `turno browser vault submit <id> confirm` or its policy says `autoSubmit: false`: then the
 *   model clicks the sign-in button itself, as a separate, visible step. The result says which.
 * - A site's extra fields (a PIN, an account code, a profile to choose: `vault add --field`) are filled
 *   the same way, into the fields the model names by ref or the ones named like them
 *   (`login-fields.ts`); a select gets the option whose value or label is the stored value.
 * - A site that holds passkeys signs in with one instead (`login-passkey.ts`), when the method
 *   asks for it, or by default (`auto`) when the page offers a passkey sign-in or the site has no
 *   password.
 * - A one-time code comes from the site's TOTP secret, or, without one, from the one-time code
 *   helper `TURNO_BROWSER_CODE_HELPER` names (`code-helper.ts`), for a code sent by email or SMS.
 */

/** What the host gives `browser_login`. */
export interface VaultAccess {
  identity: IdentityRef;
  redactor: Redactor;
  guard: VaultGuard;
  /**
   * Why the page is not filled, when code the agent ran may still reach it (`agent-code.ts`):
   * a script tool that ran on its origin, a route the agent added, code run in the server.
   */
  refuseFill?: (page: Page) => Promise<string | undefined>;
  /**
   * browser_login starts filling (`AgentCode.fillStarts`): until `end`, the host refuses every
   * script tool. `scriptRan` tells whether one ran since anyway; the fill checks it once the page
   * is held and once the values are in.
   */
  fillStarts?: () => { scriptRan(): boolean; end(): void };
  /** The secret store (tests inject a fake); default: this machine's. */
  store?: SecretStore;
  /**
   * Runs before a value goes into the page: a recording saves its trace and holds the page,
   * so the fill is never traced or screenshotted (`recordings.ts`).
   */
  beforeFill?: (page: Page) => Promise<void>;
  /**
   * Human-like input, when the identity's humanize is on: each value is typed key by key into
   * its field, as `browser_type` would. Keys go to Chrome's input pipeline and nowhere else:
   * not into a result (the redactor), a trace (`beforeFill` stopped it) or a log.
   */
  input?: HumanInput;
  /** The identity's consent lets `browser_solve_captcha` click a widget's checkbox itself (`captcha.ts`). */
  captchaClick?: boolean;
  /** The devtools recording the agent runs now ("a trace", "a video"), or is starting, or undefined. */
  devtools?: () => string | undefined;
  /** The identity's policy as the server started: TOTP off, or never submitting (`policy.ts`). */
  policy?: IdentityPolicy;
  /** Chrome's virtual authenticator for stored passkeys; undefined on an engine without it. */
  authenticators?: VaultAuthenticators;
  /** The call asked for a JSON result (`_meta.json`). */
  json?: boolean;
  /**
   * On a browser that waits for a sign-in to pass the health check: where to go first when the
   * page is on none of the site's origins.
   */
  signInUrl?: (site: VaultSite) => string | undefined;
}

/** How a browser_login result says the form was not sent (`submit confirm`). */
export const NOT_SUBMITTED = "Nothing was submitted";

export type LoginField = "username" | "password" | "code";
type Field = LoginField;

const TEXT =
  ':not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])';
/**
 * Where `browser_login` looks for each field: the first visible match, main frame first. Teach
 * mode reads the same selectors in the page to know which fields a sign-in it folds will fill.
 * A selector that reads an autocomplete also reads the one marking kept (`SAVED_AUTOCOMPLETE`):
 * the fields are found again to be filled after marking turned their autocomplete off.
 */
export const LOGIN_SELECTORS: Record<Field, string> = {
  password: 'input[type="password"]',
  username: [
    'input[autocomplete~="username" i]',
    `input[${SAVED_AUTOCOMPLETE}~="username" i]`,
    'input[type="email"]',
    'input[autocomplete~="email" i]',
    `input[${SAVED_AUTOCOMPLETE}~="email" i]`,
    'input[name*="user" i]',
    'input[id*="user" i]',
    'input[name*="email" i]',
    'input[id*="email" i]',
    'input[name*="login" i]',
    'input[id*="login" i]',
    'input[name="identifier" i]',
  ]
    .map((s) => `${s}${TEXT}`)
    .join(", "),
  code: [
    'input[autocomplete="one-time-code" i]',
    `input[${SAVED_AUTOCOMPLETE}="one-time-code" i]`,
    'input[name*="otp" i]',
    'input[id*="otp" i]',
    'input[name*="totp" i]',
    'input[name*="2fa" i]',
    'input[name*="mfa" i]',
    'input[name*="code" i]',
    'input[id*="code" i]',
  ]
    .map((s) => `${s}${TEXT}`)
    .join(", "),
};

/**
 * How the result says the form was submitted (Enter in a field of a form, or the page moved to
 * another address): a replay skips the person's own submit of a taught sign-in after it.
 */
export const SUBMITTED = "Submitted the form";
/**
 * How the result says Enter was pressed in a field that is in no form, with the page still at its
 * address: a replay skips the person's own Enter after it, not a click.
 */
export const PRESSED = "Pressed Enter";

/** How long a filled one-time code stays redacted. */
const CODE_REDACT_MS = 10 * 60_000;
/** A code with less than this left is not used; the tool waits for the next one. */
const MIN_CODE_SECONDS = 3;
/**
 * Without an earlier fill of the site on this server, a code the helper finds may be this old: the
 * person or the agent may have sent the password a few minutes before.
 */
const CODE_LOOKBACK_MS = 10 * 60_000;

function schema(): ToolSchema {
  const z = upstream().utils.z;
  const ref = (what: string) =>
    z
      .string()
      .optional()
      .describe(
        `Ref (from the page snapshot) or selector of the ${what} field, only when the tool does not find it by itself`,
      );
  return {
    name: "browser_login",
    title: "Fill a sign-in form from the vault",
    description: [
      "Fill the sign-in form of the current page with the username, password, current one-time code and any extra fields (a PIN, an account code, a profile to choose) stored for a site in this browser identity's vault (a code sent by email or SMS comes from the person's one-time code helper, when they set one; the call then waits for it).",
      "You name the site; the values are never shown to you, and they are hidden from every later result of this server.",
      "The current page must be on the site's own sign-in page (the origins it was stored with).",
      "Fields found on the page are filled (a two-step sign-in needs one call per step), then submitted unless the identity turned that off: click the sign-in button yourself only if the result says nothing was submitted.",
      "A site that holds a passkey signs in with it when the page offers one (pass the passkey button's ref when you see it); the result says which method was used.",
      `The person adds credentials with \`${commandNames().browser} vault add <identity> <site>\`.`,
    ].join(" "),
    inputSchema: z.object({
      site: z.string().describe("The site key in the vault, for example github"),
      method: z
        .enum(["auto", "passkey", "password"])
        .optional()
        .describe(
          "auto (default): a stored passkey when the page offers a passkey sign-in or the site has no password, else the password; passkey or password: only that one",
        ),
      ref: z
        .string()
        .optional()
        .describe(
          "Ref (from the page snapshot) or selector of the page's passkey sign-in button, to sign in with a stored passkey",
        ),
      usernameField: ref("username"),
      passwordField: ref("password"),
      codeField: ref("one-time code"),
      fields: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          'Refs (from the page snapshot) or selectors of the page fields for the site\'s extra vault fields, by field name (for example {"pin": "e12"}), only for those the tool does not find by itself',
        ),
    }),
    type: "action",
  };
}

/** The element's type and the origin of its frame, to check a field before a value goes in. */
async function describeField(locator: Locator): Promise<{ tag: string; type: string; origin: string } | undefined> {
  return await locator
    .evaluate(
      (el) => ({
        tag: el.tagName.toLowerCase(),
        type: ((el as HTMLInputElement).type || "text").toLowerCase(),
        origin: el.ownerDocument.location.origin,
      }),
      undefined,
      {
        timeout: 2_000,
      },
    )
    .catch(() => undefined);
}

const TEXT_TYPES = new Set(["text", "email", "tel", "number", "search", "url"]);

function fits(field: Field, d: { tag: string; type: string }): boolean {
  if (d.tag !== "input") return false;
  return field === "password" ? d.type === "password" : TEXT_TYPES.has(d.type);
}

/** The first visible field of this kind in the allowed frames, main frame first. */
async function findField(frames: Frame[], field: Field, skip: Locator[] = []): Promise<Locator | undefined> {
  for (const frame of frames) {
    const visible = frame.locator(LOGIN_SELECTORS[field]).filter({ visible: true });
    if (!skip.length) {
      const locator = visible.first();
      if ((await locator.count().catch(() => 0)) > 0) return locator;
      continue;
    }
    // An extra field found by its name (a PIN in a password input) is not the password.
    const count = await visible.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const locator = visible.nth(i);
      let taken = false;
      for (const s of skip) if (await same(locator, s)) taken = true;
      if (!taken) return locator;
    }
  }
  return undefined;
}

/**
 * What a field holds when it takes no input (disabled or read-only), or undefined when it takes
 * input or cannot be read (a read that fails, a locator without the method): then it is filled
 * as before. Only its value comes out of the page; nothing goes in.
 */
async function lockedValue(locator: Locator): Promise<string | undefined> {
  try {
    if (await locator.isEditable({ timeout: 2_000 })) return undefined;
    return await locator.inputValue({ timeout: 2_000 });
  } catch {
    return undefined;
  }
}

/** A field the model named: a snapshot ref or a selector, checked like a found one. */
async function namedField(page: Page, target: string, field: Field, site: VaultSite): Promise<Locator> {
  const locator = (/^(f\d+)?e\d+$/.test(target) ? page.getByRef(target) : page.locator(target)).first();
  const d = await describeField(locator);
  if (!d) throw new VaultError(`the ${field} field ${target} is not on the page; take a new snapshot`);
  if (!fits(field, d))
    throw new VaultError(
      `${target} is a ${d.tag}${d.tag === "input" ? ` of type ${d.type}` : ""}, not a ${field === "password" ? "password field" : "text field"}; the ${field} goes only into one`,
    );
  if (!site.origins.includes(d.origin))
    throw new VaultError(
      `${target} is in a frame of ${d.origin}, not one of the site's origins (${site.origins.join(", ")})`,
    );
  return locator;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scriptDuringFill =
  "browser_login puts no vault value into this page: a script of the agent ran while it was filling.";

/** The tool. Its schema is built on first use, so importing the registry does not load the bundle. */
export function loginTool(): TurnoTool {
  let built: ToolSchema | undefined;
  /** When this server last filled each site's sign-in: a one-time code sent before is an old one. */
  const lastFill = new Map<string, Date>();
  return {
    get schema() {
      built ??= schema();
      return built;
    },
    async handle(ctx, params) {
      // From here to its end, the script tools are refused on every page (`AgentCode.fillStarts`),
      // for this tool and a flow's browser_login step alike.
      const fill = ctx.vault?.fillStarts?.();
      const scriptRan = () => fill?.scriptRan() === true;
      /** Every element handle this call takes, disposed of as it ends unless the guard keeps it. */
      const handles: ElementHandle[] = [];
      /** The handles of the nodes a fill went into: the guard keeps them for the page's hold. */
      const kept = new Set<ElementHandle>();
      /** The node `locator` finds now, or undefined when it finds none or cannot be read. */
      const nodeOf = async (locator: Locator) => {
        try {
          const node = await locator.elementHandle({ timeout: 1_000 });
          if (node) handles.push(node);
          return node ?? undefined;
        } catch {
          return undefined;
        }
      };
      try {
        const vault = ctx.vault;
        if (!vault) throw new VaultError("browser_login needs a browser identity: this server runs without --identity");
        const devtools = devtoolsRefusal(vault.devtools?.());
        if (devtools) throw new VaultError(devtools);
        const recording = recordingReason(ctx.config);
        if (recording)
          throw new VaultError(
            `browser_login is off while this server records ${recording} (it would keep the filled values); start it without that option`,
          );
        const { id, env } = vault.identity;
        const siteKey = params.site as string;
        const found = vaultSite(id, siteKey, env);
        if (!found)
          throw new VaultError(
            `identity "${id}" has no credentials for "${siteKey}" in its vault; the person adds them with: ${commandNames().browser} vault add ${id} ${siteKey} --url <sign-in page>`,
          );
        const { site } = found;
        // The policy wins over the vault's own submit setting.
        const submit = vault.policy?.autoSubmit === false ? "confirm" : found.submit;
        const totpOff = vault.policy?.disabled?.includes("totp") === true;
        const page = ctx.stock?.currentPage();
        if (!page) throw new VaultError("no page is open; navigate to the sign-in page first");
        const signIn = originAllowed(site, page.url()) ? undefined : vault.signInUrl?.(site);
        if (signIn) await page.goto(signIn, { waitUntil: "domcontentloaded", timeout: 20_000 });
        if (!originAllowed(site, page.url())) {
          throw new VaultError(
            `this page is on ${safeOrigin(page.url())}, not on an origin "${siteKey}" was stored for (${site.origins.join(", ")}); navigate to its sign-in page first`,
          );
        }
        const reached = await vault.refuseFill?.(page);
        if (reached) throw new VaultError(reached);
        const frames = page.frames().filter((f) => originAllowed(site, f.url()));
        const store = { env, ...(vault.store ? { store: vault.store } : {}) };

        const method = (params.method as "auto" | "passkey" | "password" | undefined) ?? "auto";
        const unavailable =
          method === "password" ? undefined : passkeyUnavailable(vault.authenticators, vault.policy, ctx.engine);
        if (method === "passkey" && unavailable)
          throw new VaultError(`browser_login cannot use a passkey: ${unavailable}`);
        if (method === "passkey" && site.passkeys === 0)
          throw new VaultError(
            `"${siteKey}" holds no passkey in the vault of identity "${id}": sign in with method "password"`,
          );
        let read: Credential | undefined;
        if (method !== "password" && !unavailable && site.passkeys > 0 && vault.authenticators) {
          read = await readCredential(id, siteKey, store);
          const usable = usablePasskeys(page, site, read, vault.policy);
          const wanted =
            method === "passkey" ||
            read.password === undefined ||
            params.ref !== undefined ||
            (usable.length > 0 && (await offersPasskey(page, site, usable, vault.authenticators)));
          if (wanted) {
            const json = vault.json === true;
            if (!usable.length) return rpMismatch({ page, siteKey, credential: read, site, json });
            const humanized = vault.input && vault.input.levelFor(page) !== "off" ? vault.input : undefined;
            return await signInWithPasskey(
              {
                page,
                siteKey,
                site,
                identity: id,
                credential: read,
                authenticators: vault.authenticators,
                policy: vault.policy,
                submits: submit === "auto",
                ref: params.ref as string | undefined,
                usernameField: params.usernameField as string | undefined,
                redact: (value, label) => vault.redactor.add(value, label),
                hold: (held) => vault.guard.mark(held),
                ...(vault.beforeFill ? { beforeFill: vault.beforeFill } : {}),
                human: (locator) => (humanized ? humanized.wrapLocator(locator, page) : locator),
                env,
                json,
                snapshot: async () =>
                  ctx.stock ? await ctx.stock.call("browser_snapshot", {}, { snapshot: true }) : undefined,
              },
              usable,
            );
          }
        }

        const fields = new Map<Field, Locator>();
        for (const field of ["username", "password", "code"] as const) {
          const named = params[`${field}Field`] as string | undefined;
          const locator = named ? await namedField(page, named, field, site) : await findField(frames, field);
          if (locator) fields.set(field, locator);
        }
        // The extra fields are looked for in the form of the password (else the username, else the
        // code), never in a neighbouring form of the page: a username found by a loose selector may
        // be in another form when the sign-in form has none.
        const anchor = fields.get("password") ?? fields.get("username") ?? fields.get("code");
        const extras = await extraFields(
          page,
          frames,
          site,
          siteKey,
          params.fields as Record<string, string> | undefined,
          anchor,
          [fields.get("username"), fields.get("code")].filter((l): l is Locator => !!l),
        );
        // A PIN in a password input before the password was found first as the password: the
        // password is the next password input of that same form. With none there, a page that has
        // no other password input at all asks for the PIN alone (a second step); one that has
        // another, in a different form, is a form to set a PIN before the sign-in form, and
        // nothing is filled until the model names the fields.
        const password = fields.get("password");
        if (password && !params.passwordField)
          for (const extra of extras.found)
            if (await same(extra.locator, password)) {
              const taken = extras.found.map((e) => e.locator);
              const next = await nextPassword(password, frames, taken);
              if (next) fields.set("password", next);
              else if (!(await findField(frames, "password", taken))) fields.delete("password");
              else
                throw new VaultError(
                  `the first password input of the page took the ${extra.name}, and its form has no other password input, while another form of the page has one; nothing was filled. Take a snapshot and pass the sign-in form's fields by ref: passwordField, usernameField, and fields (for example {"${extra.name}": "e12"})`,
                );
              break;
            }
        if (!fields.size && !extras.found.length) {
          throw new VaultError(
            `found no username, password, one-time code${site.fields.length ? " or extra" : ""} field on ${safeOrigin(page.url())}; take a snapshot and pass the field's ref as usernameField, passwordField, codeField${site.fields.length ? ` or in fields (a secret field: a password input, or a tel input that says the field's name)` : ""}`,
          );
        }

        const credential: Credential = read ?? (await readCredential(id, siteKey, store));
        if (credential.password === undefined || credential.username === undefined)
          throw new VaultError(
            `"${siteKey}" holds passkeys only, no password${unavailable ? `, and ${unavailable.replace(/: sign in with method "password"$/, "")}` : ': sign in with method "passkey"'}`,
          );
        const skipped: string[] = [];
        // On a later step of a sign-in, the username input may stay on the page disabled or
        // read-only, holding the username the first step took: it cannot be filled, and is left
        // as it is. Read in Node, so no value goes into the page. One that holds nothing is
        // filled as before, and that fill fails.
        // One that holds another username stops the call with nothing filled: the password goes
        // only with the vault's username, as when it is filled. An input locked at this check and
        // enabled later stops too, where the fill would have waited and overwritten it; the stop
        // fills nothing, so it is kept.
        // The match is trimmed and ignores case: sites echo a username back in another case (a
        // user ID in capitals). A site that tells two accounts apart by case alone is a rare case,
        // accepted here.
        const username = fields.get("username");
        const held = username ? await lockedValue(username) : undefined;
        if (held?.trim()) {
          if (held.trim().toLowerCase() !== credential.username.trim().toLowerCase())
            throw new VaultError(
              `the username field is disabled or read-only and holds another username than the one stored for "${siteKey}"; nothing was filled. Go back to the first step of the sign-in, or sign out, and call browser_login again`,
            );
          fields.delete("username");
          skipped.push("the username (already on the page, in a disabled or read-only field)");
        }
        if (extras.missing.length)
          skipped.push(
            `the ${list(extras.missing)} (no field of the page matched; ${refHint(extras.missing.some((n) => !site.choices.includes(n)))})`,
          );
        let code: string | undefined;
        if (fields.has("code")) {
          if (totpOff) {
            fields.delete("code");
            skipped.push("the one-time code (the identity's policy turns TOTP off)");
          } else if (!credential.totp) {
            const helper = codeHelper(env);
            if (!helper) {
              fields.delete("code");
              skipped.push(
                "the one-time code (no TOTP secret is stored for this site, and no one-time code helper is set)",
              );
            } else {
              const since = lastFill.get(siteKey) ?? new Date(Date.now() - CODE_LOOKBACK_MS);
              code = await codeFromHelper(
                helper,
                { identity: id, site: siteKey, origin: safeOrigin(page.url()), since },
                env,
              );
              if (!code) {
                fields.delete("code");
                skipped.push("the one-time code (the one-time code helper had none)");
              }
            }
          } else {
            const left = totpSecondsLeft(credential.totp);
            if (left < MIN_CODE_SECONDS) await sleep(left * 1000 + 200);
            code = totp(credential.totp);
          }
        }
        if (!fields.size && !extras.found.length)
          throw new VaultError(`nothing to fill on ${safeOrigin(page.url())}: ${skipped.join("; ")}`);
        await vault.beforeFill?.(page);
        // Redact first: from here on no result or error of this server shows a value.
        vault.redactor.addName(credential.username, `${siteKey} username`);
        vault.redactor.add(credential.password, `${siteKey} password`);
        if (code) vault.redactor.add(code, `${siteKey} one-time code`, CODE_REDACT_MS);
        redactFields(vault.redactor, siteKey, credential.fields, site.choices);
        vault.guard.mark(page);
        // The exact fields filled are emptied as their document is hidden or unloaded, the extra
        // fields that hold a secret included (a PIN in a tel input is no password-like field).
        const secretFields = [
          ...[...fields].map(([name, locator]) => ({ name, locator })),
          ...extras.found.filter((e) => !e.select && !site.choices.includes(e.name)),
        ];
        await vault.guard.markFields(
          page,
          secretFields.map((f) => f.locator),
        );
        // The page is held now: what ran on it since the first check refuses the fill here.
        // A devtools recording that started since the first check, as this page came to be held.
        const late =
          (await vault.refuseFill?.(page)) ??
          (scriptRan() ? scriptDuringFill : undefined) ??
          devtoolsRefusal(vault.devtools?.());
        if (late) throw new VaultError(late);

        const values: Record<Field, string | undefined> = {
          username: credential.username,
          password: credential.password,
          code,
        };
        const filled: string[] = [];
        /**
         * The values this call typed so far, to tell an input it filled already: not empty ones, nor
         * the choices (a profile), which are no secret.
         */
        const put: string[] = [];
        /**
         * The node each secret field's fill went into, by field name, to empty it on a stop: the one
         * its locator finds right before and right after the fill. When those are two nodes, the
         * page changed as it was filled, and none is noted: both are kept in `unsure`, to empty
         * them too, since the value may be in either.
         */
        const nodes = new Map<string, ElementHandle>();
        const unsure = new Map<string, ElementHandle[]>();
        const keep = async (name: string, locator: Locator, before: ElementHandle | undefined) => {
          if (!before) return;
          const after = await nodeOf(locator);
          let into: ElementHandle[];
          if (after && (await sameNode(before, after))) {
            into = [after];
            nodes.set(name, after);
          } else {
            into = after ? [before, after] : [before];
            unsure.set(name, into);
          }
          // Screenshots of the held page cover these nodes, whatever the selector finds later.
          for (const node of into) kept.add(node);
          vault.guard.keepNodes(page, locator, into);
        };
        /**
         * Empties the secret fields on a stop, and says which of those this call filled it emptied
         * and which it could not. No value. A field this call filled is emptied through the node
         * its fill went into, not found again by its selector, which may find another input now;
         * only that node says a field was emptied. Each field not emptied through it is also
         * emptied through the nodes in `unsure` and by its selector, as before, and is one it could
         * not: the value may be in any of them, or in none.
         */
        const empty = async () => {
          const emptied: string[] = [];
          const failed: string[] = [];
          for (const { name, locator } of secretFields) {
            const node = nodes.get(name);
            const done = node !== undefined && (await emptyNode(node));
            if (!done) {
              for (const other of unsure.get(name) ?? []) await emptyNode(other);
              await locator.fill("", { timeout: STOP_MS }).catch(() => {});
            }
            if (filled.includes(name)) (done ? emptied : failed).push(name === "code" ? "one-time code" : name);
          }
          if (!failed.length) return "the filled fields were emptied";
          const them = `the ${list(failed)} field${failed.length > 1 ? "s" : ""} could not be emptied; check the page`;
          return emptied.length
            ? `the ${list(emptied)} field${emptied.length > 1 ? "s were" : " was"} emptied, ${them}`
            : them;
        };
        let last: Locator | undefined;
        let lastField: Locator | undefined;
        // With humanize on, the fields are clicked into and typed key by key (`human-input.ts`).
        const humanized = vault.input && vault.input.levelFor(page) !== "off" ? vault.input : undefined;
        // The extra fields go first: a profile chosen in a select may change the form around it,
        // and Enter then goes into the username, password or code, as before.
        for (const extra of extras.found) {
          const value = credential.fields?.[extra.name];
          if (value === undefined)
            throw new VaultError(
              `the secret store item of "${siteKey}" holds no value for its field ${extra.name}; add the site again with ${commandNames().browser} vault add`,
            );
          const typed = humanized ? humanized.wrapLocator(extra.locator, page) : extra.locator;
          const secret = !extra.select && !site.choices.includes(extra.name);
          const before = secret ? await nodeOf(extra.locator) : undefined;
          try {
            await fillExtra(extra, value, typed);
          } catch (error) {
            throw new VaultError(`could not fill the ${extra.name} field: ${vault.redactor.text(firstLine(error))}`);
          }
          if (!extra.select) {
            await disableAutocomplete(extra.locator);
          }
          filled.push(extra.name);
          if (secret) await keep(extra.name, extra.locator, before);
          if (!extra.select) {
            if (value && !site.choices.includes(extra.name)) put.push(value);
            last = typed;
            lastField = extra.locator;
          }
        }
        for (const [field, found] of fields) {
          // Each field is found again by its selector here. When the page removed or moved the
          // field, the selector may find an input this call filled already (a PIN in a password
          // input): it is not overwritten. The input's value is read and compared here, so no
          // value goes into the page; one equal to the field's own value is no other field's.
          // When it cannot be read, the fill goes ahead, as before.
          // A read that failed waited for the field: the fill waits what is left of its 5 s.
          const began = Date.now();
          const now = put.length ? await found.inputValue({ timeout: 2_000 }).catch(() => undefined) : undefined;
          if (now !== undefined && now !== values[field] && put.includes(now)) {
            const emptied = await empty();
            throw new VaultError(
              `the ${field} field now holds a value this call already filled (the page may have removed or moved it): ${emptied}; nothing was submitted. Take a snapshot and call browser_login again.`,
            );
          }
          const locator = humanized ? humanized.wrapLocator(found, page) : found;
          // Taking its node waits for a missing input too: then the fill waits what is left.
          const before = await nodeOf(found);
          const missed = (put.length > 0 && now === undefined) || !before;
          const wait = missed ? Math.max(1, 5_000 - (Date.now() - began)) : 5_000;
          try {
            await locator.fill(values[field]!, { timeout: wait });
          } catch (error) {
            throw new VaultError(`could not fill the ${field} field: ${vault.redactor.text(firstLine(error))}`);
          }
          // Partial hardening: set autocomplete="off" only after filling, so selectors like
          // `input[autocomplete~="username" i]` still match during fill().
          await disableAutocomplete(found);
          filled.push(field);
          await keep(field, found, before);
          if (values[field]) put.push(values[field]!);
          last = locator;
          lastField = found;
        }

        if (scriptRan()) {
          const emptied = await empty();
          throw new VaultError(
            `${scriptDuringFill} ${emptied[0]!.toUpperCase()}${emptied.slice(1)}; nothing was submitted.`,
          );
        }
        // A code sent before this fill is an old one, the code just typed included.
        if (filled.includes("username") || filled.includes("password") || filled.includes("code"))
          lastFill.set(siteKey, new Date(Date.now() - 5_000));
        const names = filled.map((f) => (f === "code" ? "one-time code" : f));
        const lines = [
          `Filled the ${list(names)} of "${siteKey}" from the vault of identity "${id}" on ${safeOrigin(page.url())}. The values are hidden as [vault: ...] in every result.`,
        ];
        if (skipped.length) lines.push(`Not filled: ${skipped.join("; ")}.`);
        if (submit === "auto" && last) {
          // Enter sends a form only from a field of one; without a form the page may act on it or not.
          const inForm = await lastField!
            .evaluate((el) => !!(el as HTMLInputElement).form, undefined, { timeout: 2_000 })
            .catch(() => false);
          const before = page.url();
          await last.press("Enter", { timeout: 5_000 });
          await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
          if (inForm || page.url() !== before)
            lines.push(`${SUBMITTED} (this identity submits sign-ins itself). Check the page below for the result.`);
          else
            lines.push(
              `${PRESSED} in the last filled field, which is in no form, and the page stayed at its address: if it did not sign in, click its sign-in button yourself (it is in the snapshot below).`,
            );
        } else {
          lines.push(`${NOT_SUBMITTED}: click the sign-in button yourself (it is in the snapshot below).`);
        }
        const snapshot = ctx.stock ? await ctx.stock.call("browser_snapshot", {}, { snapshot: true }) : undefined;
        const text = [`### Result`, ...lines].join("\n");
        return { content: [{ type: "text", text }, ...(snapshot?.content ?? [])] };
      } finally {
        fill?.end();
        // Not awaited: a disposal that hangs on a page that stopped answering holds up nothing.
        void Promise.allSettled(handles.filter((node) => !kept.has(node)).map((node) => node.dispose()));
      }
    },
  };
}

/** How long each step of emptying a field on a stop may wait: a field that takes no input waits no longer. */
const STOP_MS = 2_000;

/** Whether two element handles are the same node. */
async function sameNode(a: ElementHandle, b: ElementHandle): Promise<boolean> {
  return await a.evaluate((x, y) => x === y, b).catch(() => false);
}

/**
 * Empties a node a fill went into, and whether it is in the page and empty now. Its value is read
 * in Node, so no value goes into the page. A node the page removed cannot be submitted, but it
 * counts as not emptied: the page may have kept its value elsewhere.
 */
async function emptyNode(node: ElementHandle): Promise<boolean> {
  try {
    await node.fill("", { timeout: STOP_MS });
    if (!(await node.evaluate((n) => n.isConnected))) return false;
    return (await node.inputValue({ timeout: STOP_MS })) === "";
  } catch {
    return false;
  }
}

/** browser_login refused while the agent records `devtools` ("a trace") with the devtools capability. */
function devtoolsRefusal(devtools: string | undefined): string | undefined {
  return devtools
    ? `browser_login is off while you record ${devtools} with the devtools capability (it would keep the filled values); stop it first`
    : undefined;
}

/**
 * What of the server's config records page content a filled value would end up in. The devtools
 * capability alone records nothing (a trace or video starts only when the agent asks), so it is
 * checked per call instead (`VaultAccess.devtools`).
 */
export function recordingReason(config: unknown): string | undefined {
  const c = config as {
    saveSession?: boolean;
    saveVideo?: unknown;
    browser?: { contextOptions?: { recordHar?: unknown; recordVideo?: unknown } };
  };
  if (c.saveSession) return "the session (--save-session)";
  if (c.saveVideo || c.browser?.contextOptions?.recordVideo) return "video (browser.contextOptions.recordVideo)";
  if (c.browser?.contextOptions?.recordHar) return "a HAR file (browser.contextOptions.recordHar)";
  return undefined;
}

function list(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "this page";
  }
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0] ?? "";
}

async function disableAutocomplete(field: Locator): Promise<void> {
  await field
    .evaluate((el) => {
      if (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "password") {
        el.setAttribute("autocomplete", "off");
      }
    })
    .catch(() => undefined);
}
