import type { ElementHandle, Page } from "@playwright/test";
import { requireSecretStore } from "turno-core/secrets";
import { type Fingerprint, differences, fingerprintFrom, seenInPage } from "./fingerprint.js";
import { LOGIN_SELECTORS } from "./login-tool.js";
import { readIdentitySettings } from "./settings.js";
import { type VaultSite, originAllowed, readCredential, vaultSite } from "./vault.js";

const ACTION_MS = 5_000;

function requirePrivatePlaywright(): void {
  const debug = (process.env.DEBUG ?? "").split(/[\s,]+/);
  if (
    debug.some(
      (pattern) =>
        !pattern.startsWith("-") &&
        (pattern.startsWith("pw:") || (pattern.includes("*") && "pw:".startsWith(pattern.split("*")[0]!))),
    )
  )
    throw new Error(
      "Playwright debug logging prints values. Run without DEBUG to use vault values or sensitive parameters.",
    );
}

/** Select a visible element by its saved locators, keeping the handle tied to its document. */
export async function flowTarget(
  page: Page,
  selectors: readonly string[],
  fingerprint?: Fingerprint,
): Promise<ElementHandle> {
  const until = Date.now() + ACTION_MS;
  do {
    for (const selector of selectors) {
      const locator = page.locator(selector);
      if ((await locator.count().catch(() => 0)) !== 1 || !(await locator.isVisible().catch(() => false))) continue;
      const element = await locator.elementHandle({ timeout: Math.max(1, until - Date.now()) }).catch(() => null);
      if (!element) continue;
      if (!fingerprint) return element;
      const seen = await element.evaluate(seenInPage).catch(() => undefined);
      const current = fingerprintFrom(seen, page.url());
      if (current && differences(fingerprint, current).length === 0) return element;
      await element.dispose().catch(() => {});
      throw new Error("The saved locator found a different element. Check the recorded target.");
    }
    if (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error("No saved locator found exactly one visible element.");
}

function parameters(): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(process.env.TURNO_BROWSER_FLOW_PARAMS ?? "{}");
  } catch {
    throw new Error("TURNO_BROWSER_FLOW_PARAMS must contain a JSON object.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("TURNO_BROWSER_FLOW_PARAMS must contain a JSON object.");
  return value as Record<string, unknown>;
}

function paramValue(name: string, fallback?: string): string {
  const values = parameters();
  const value = Object.hasOwn(values, name) ? values[name] : fallback;
  if (typeof value !== "string") throw new Error(`Set the flow parameter "${name}" in TURNO_BROWSER_FLOW_PARAMS.`);
  return value;
}

export function flowParam(name: string, fallback?: string): string {
  const value = paramValue(name, fallback);
  if (value.startsWith("keychain:")) throw new Error(`Mark "${name}" sensitive before exporting a keychain parameter.`);
  return value;
}

async function elementOrigin(element: ElementHandle): Promise<string> {
  return await element.evaluate((node) => node.ownerDocument?.location.origin ?? "");
}

/** Keep secret arguments out of Playwright's input call log and fill the pinned document. */
async function fillSensitive(element: ElementHandle, value: string): Promise<void> {
  await element.evaluate((node, input) => {
    if (!(node instanceof HTMLElement) || !node.isConnected) throw new Error("The input document changed.");
    node.focus();
    if (!node.isConnected) throw new Error("The input document changed.");
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      const prototype = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setValue = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (!setValue || node.disabled || node.readOnly) throw new Error("The field is unavailable.");
      setValue.call(node, input);
    } else if (node.isContentEditable) node.textContent = input;
    else throw new Error("The field is unavailable.");
    node.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
  }, value);
}

/** Fill a sensitive parameter without returning its value to the test. */
export async function flowFillSecret(
  page: Page,
  selectors: readonly string[],
  fingerprint: Fingerprint | undefined,
  origin: string,
  param: string,
  submit: boolean,
): Promise<void> {
  requirePrivatePlaywright();
  const ref = paramValue(param);
  if (!ref.startsWith("keychain:") || ref.length === "keychain:".length)
    throw new Error(`Flow parameter "${param}" needs a keychain:<item> reference.`);
  if (new URL(page.url()).origin !== origin) throw new Error("Open the recorded origin before filling this parameter.");
  const element = await flowTarget(page, selectors, fingerprint);
  try {
    if ((await elementOrigin(element)) !== origin) throw new Error("The field is on a different origin.");
    const value = await requireSecretStore(process.env).get(ref.slice("keychain:".length));
    if (value === undefined) throw new Error("The referenced item is missing.");
    await fillSensitive(element, value);
    if (submit) await element.press("Enter", { timeout: ACTION_MS });
  } catch {
    throw new Error(
      `Could not fill the referenced value for "${param}". Check the item and field on the recorded origin.`,
    );
  } finally {
    await element.dispose().catch(() => {});
  }
}

export function flowLoginProblem(site: VaultSite, method: "auto" | "password"): string | undefined {
  if (!site.password || (method === "auto" && site.passkeys > 0)) return "choose a password-only sign-in";
  if (site.totp || site.fields.length) return "add the additional sign-in fields by hand";
  return undefined;
}

/** Fill a top-level password form from turno's vault, observing its current submit policy. */
export async function flowVaultLogin(
  page: Page,
  id: string,
  key: string,
  method: "auto" | "password",
): Promise<"submitted" | "pressed" | undefined> {
  requirePrivatePlaywright();
  const found = vaultSite(id, key);
  if (!found) throw new Error(`Add "${key}" to the vault for "${id}" before running this test.`);
  const policy = readIdentitySettings(id)?.policy;
  if (policy?.disabled?.includes("login")) throw new Error("The identity policy has turned off vault sign-in.");
  const problem = flowLoginProblem(found.site, method);
  if (problem) throw new Error(`Complete the vault sign-in for "${key}": ${problem}.`);
  if (!originAllowed(found.site, page.url())) throw new Error("Open one of the vault site's allowed origins first.");

  const password = await flowTarget(page, [`${LOGIN_SELECTORS.password}:visible`]);
  let username: ElementHandle | undefined;
  try {
    const credential = await readCredential(id, key);
    if (!credential.password || credential.totp || Object.keys(credential.fields ?? {}).length)
      throw new Error("The vault entry needs a password-only form.");
    const origin = await elementOrigin(password);
    if (!originAllowed(found.site, origin) || origin !== new URL(page.url()).origin)
      throw new Error("The form is on a different origin.");
    if (credential.username) {
      username = await flowTarget(page, [`:is(${LOGIN_SELECTORS.username}):visible`]);
      const sameForm = await username.evaluate(
        (node, other) =>
          node.ownerDocument === other.ownerDocument &&
          (node as HTMLInputElement).form === (other as HTMLInputElement).form,
        password,
      );
      if (!sameForm) throw new Error("The username and password are in different forms.");
      await fillSensitive(username, credential.username);
    }
    await fillSensitive(password, credential.password);
    if (found.submit === "confirm" || policy?.autoSubmit === false) return undefined;
    const inForm = await password.evaluate((element) => !!(element as HTMLInputElement).form);
    const before = page.url();
    await password.press("Enter", { timeout: ACTION_MS });
    await page.waitForLoadState("domcontentloaded", { timeout: ACTION_MS }).catch(() => {});
    return inForm || page.url() !== before ? "submitted" : "pressed";
  } catch {
    throw new Error(`Could not complete the vault sign-in for "${key}". Check the vault entry and the sign-in form.`);
  } finally {
    await password.dispose().catch(() => {});
    await username?.dispose().catch(() => {});
  }
}
