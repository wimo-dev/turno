/**
 * reCAPTCHA v3: recognised, never answered.
 *
 * v3 has no widget and no visible challenge: the page loads `api.js?render=<key>` (or the
 * enterprise entry) and calls `grecaptcha.execute` itself, and Google scores the browser's
 * behaviour. Minting a token elsewhere is what the plan excludes, so turno does nothing to the
 * widget. What it can do is say the page keeps one, so the solve tool never sits waiting for a
 * grid that will not come, and so the person knows why a page scores its actions.
 */

import type { Page } from "patchright-core";

/** The v3 site keys a page renders with, and whether its own scripts call `execute`. */
export interface RecaptchaV3 {
  keys: readonly string[];
  /** The page's scripts call `grecaptcha.execute`, which is how a v3 score is asked for. */
  executes: boolean;
  enterprise: boolean;
}

/** Reads the page's scripts and their `src` for a v3 render key; undefined when there is none. */
export async function readRecaptchaV3(page: Page): Promise<RecaptchaV3 | undefined> {
  return await page
    .evaluate(() => {
      const keys = new Set<string>();
      let enterprise = false;
      for (const script of Array.from(document.scripts)) {
        const src = script.src ?? "";
        let url: URL;
        try {
          url = new URL(src);
        } catch {
          continue;
        }
        if (!url.hostname.endsWith("google.com") && !url.hostname.endsWith("recaptcha.net")) continue;
        if (!/\/(?:recaptcha|recaptcha\/enterprise)\/(?:api|enterprise)\.js$/.test(url.pathname)) continue;
        enterprise ||= url.pathname.includes("enterprise");
        const render = url.searchParams.get("render");
        if (render && render !== "explicit") keys.add(render);
      }
      // The page may also keep the key in its own bootstrapping, as the enterprise snippet does.
      for (const script of Array.from(document.scripts)) {
        const text = script.textContent ?? "";
        const at = text.indexOf("grecaptcha");
        if (at < 0) continue;
        if (/["']sitekey["']\s*:\s*["']([0-9A-Za-z_-]{20,})["']/.exec(text)?.[1]) {
          keys.add(/["']sitekey["']\s*:\s*["']([0-9A-Za-z_-]{20,})["']/.exec(text)![1]!);
        }
      }
      const executes = Array.from(document.scripts).some((script) =>
        (script.textContent ?? "").includes("grecaptcha.execute"),
      );
      if (keys.size === 0) return undefined;
      return { keys: [...keys], executes, enterprise };
    })
    .catch(() => undefined);
}

/** The line the solve tool adds for a v3 page: what it is, and what the browser will not do. */
export function recaptchaV3Note(v3: RecaptchaV3): string {
  return `This page uses reCAPTCHA v3 (${v3.keys.length} key${v3.keys.length === 1 ? "" : "s"}${v3.enterprise ? ", enterprise" : ""}): it has no widget to answer, and this browser does not mint score tokens for it. The page scores the browser's own behaviour, so continue the step the person asked for with ordinary input; if the site refuses, hand it to the person with browser_request_human.`;
}
