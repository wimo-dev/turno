/**
 * Cloudflare's interstitial ("Just a moment..."): waited out, never clicked through blindly.
 *
 * The page serves `_cf_chl_opt` with the check's own `ctype`: `non-interactive` runs Cloudflare's
 * script and needs no click, `managed` may show a Turnstile checkbox, and `interactive` shows one.
 * The wait ends when the clearance cookie arrives, when the page's own challenge marks are gone, or
 * when it navigates away from the check; a click is only ever the Turnstile one the solve tool
 * already plays under consent, and this module hands the Turnstile back to it instead of clicking.
 *
 * Nothing here sends anything outside the browser. Every attempt is a reputation line the caller
 * writes before the wait starts.
 */

import type { BrowserContext, Page } from "patchright-core";
import { hasClearance } from "./captcha-core/signals.js";

/** Cloudflare's check types, as `_cf_chl_opt` names them. */
export type CloudflareCtype = "non-interactive" | "managed" | "interactive";

/** What the page's own script says the check is, when the page carries `_cf_chl_opt`. */
export interface CloudflareCheck {
  ctype?: CloudflareCtype;
  /** The ray id Cloudflare prints in the footer, when it prints one. */
  rayId?: string;
  /** A Turnstile widget is on the page and its checkbox is for the person or the solve tool. */
  turnstile: boolean;
}

export type InterstitialOutcome = { state: "cleared" } | { state: "waiting" } | { state: "hang"; why: string };

/** The cookies Cloudflare sets once the check is passed. */
export const CLEARANCE_COOKIES = ["cf_clearance"] as const;

/** Why a hang: the browser went away, or a blank page took over for too long, or Cloudflare stalled. */
export function interstitialHang({
  disconnected,
  blankForMs,
  holdsText,
}: {
  disconnected: boolean;
  blankForMs: number;
  holdsText: boolean;
}): string | undefined {
  if (disconnected) return "the browser disconnected while the check was waiting";
  if (blankForMs >= 10_000) return "the check left a blank page for more than ten seconds";
  if (holdsText) return "Cloudflare says the verification is taking longer than expected";
  return undefined;
}

/**
 * Whether a request's own `set-cookie` headers set the clearance: the cookie in the context can
 * take a turn before it shows, and this answer comes from the tab's list the solver already reads.
 */
export function clearanceIn(headers: readonly string[]): boolean {
  return hasClearance(headers);
}

/** Whether any of the context's cookies is Cloudflare's clearance. */
export async function hasClearanceCookie(
  context: Pick<BrowserContext, "cookies">,
  names: readonly string[] = CLEARANCE_COOKIES,
): Promise<boolean> {
  const cookies = await context.cookies().catch(() => [] as Awaited<ReturnType<BrowserContext["cookies"]>>);
  return cookies.some((cookie) => names.includes(cookie.name));
}

/**
 * Reads the challenge from the page itself: the `ctype` its script carries, the Turnstile inside
 * it, and the footer's ray id. Undefined for a page that is not Cloudflare's check.
 */
export async function readCloudflareCheck(page: Page): Promise<CloudflareCheck | undefined> {
  return await page
    .evaluate(() => {
      const html = document.documentElement?.outerHTML ?? "";
      const at = html.indexOf("_cf_chl_opt");
      const ctype =
        at < 0
          ? undefined
          : /"ct"\\s*:\\s*"(non-interactive|managed|interactive)"/.exec(html.slice(at, at + 4000))?.[1];
      const ray =
        /Ray ID:\\s*<[^>]*>\\s*([0-9a-f]{12,})/i.exec(html)?.[1] ??
        /Ray ID:[^0-9a-f]{0,40}([0-9a-f]{12,})/i.exec(html)?.[1];
      const turnstile =
        Boolean(document.querySelector(".cf-turnstile[data-sitekey]")) ||
        Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]'));
      if (at < 0 && !ray && !turnstile) return undefined;
      return {
        ...(ctype ? { ctype: ctype as "non-interactive" | "managed" | "interactive" } : {}),
        ...(ray ? { rayId: ray } : {}),
        turnstile,
      };
    })
    .catch(() => undefined);
}

/** Whether the page still shows the check: its title's ellipsis and its own marks. */
export async function interstitialShowing(page: Page): Promise<boolean> {
  return await page
    .evaluate(() => {
      const title = document.title ?? "";
      const ellipsis = title.endsWith("...") || title.endsWith("\\u2026");
      const marks =
        Boolean(document.querySelector("#challenge-success-text")) ||
        Boolean(document.querySelector(".footer .clearfix .ray-id")) ||
        Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]')) ||
        document.documentElement?.outerHTML.includes("_cf_chl_opt") === true;
      return ellipsis || marks;
    })
    .catch(() => false);
}

export interface InterstitialOptions {
  page: Page;
  /** The context the clearance cookie lands in. */
  context: Pick<BrowserContext, "cookies">;
  /** How long the check may take (the plan's 120 s). */
  timeoutMs?: number;
  /** How often the page is read (500 ms). */
  pollMs?: number;
  /** What the original page was, to see a navigation away from the check. */
  originalUrl?: string;
  /**
   * The tab's requests with their response headers, when the caller has them: a clearance set in
   * a `set-cookie` there ends the wait before the cookie store shows it.
   */
  headers?: () => Promise<readonly (readonly string[])[]>;
}

/**
 * Waits for Cloudflare's own check to clear, without clicking anything. It returns `cleared` at the
 * first of: the clearance cookie, the page's challenge marks gone, or a navigation back to the site;
 * `hang` when the page itself says it is stuck; and `waiting` when the time ran out.
 */
export async function waitInterstitial(options: InterstitialOptions): Promise<InterstitialOutcome> {
  const { page, context } = options;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollMs = options.pollMs ?? 500;
  const started = Date.now();
  let blankSince: number | undefined;
  while (Date.now() - started < timeoutMs) {
    if (page.isClosed()) return { state: "hang", why: "the page closed while the check was waiting" };
    if (await hasClearanceCookie(context)) return { state: "cleared" };
    if (options.headers && (await options.headers().catch(() => [])).some(clearanceIn)) return { state: "cleared" };
    const url = page.url();
    if (options.originalUrl && url.startsWith(options.originalUrl) && url !== options.originalUrl)
      return { state: "cleared" };
    if (!(await interstitialShowing(page))) return { state: "cleared" };
    const blank = url === "about:blank" || url === "";
    blankSince = blank ? (blankSince ?? Date.now()) : undefined;
    const holdsText = await page
      .evaluate(() => (document.body?.textContent ?? "").includes("Verification is taking longer than expected"))
      .catch(() => false);
    const why = interstitialHang({
      disconnected: false,
      blankForMs: blankSince === undefined ? 0 : Date.now() - blankSince,
      holdsText,
    });
    if (why) return { state: "hang", why };
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  return { state: "waiting" };
}
