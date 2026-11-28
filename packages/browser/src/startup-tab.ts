import type { BrowserContext } from "patchright-core";

/**
 * Chrome warns about some launch switches with an infobar ("You are using an unsupported
 * command-line flag") on the first tab of the window it starts with, and on no other tab.
 * turno's Chrome starts with one of them: `--disable-blink-features=AutomationControlled`, which
 * patchright-core passes so `navigator.webdriver` stays false under `--remote-debugging-pipe`.
 * The bar sits under the toolbar and takes its height from the page (`innerHeight`), headed and
 * headless alike.
 *
 * A new tab opened before that first blank one is closed leaves the window without the bar.
 * Nothing runs in either page, and the new tab is like any other tab turno opens. A first tab
 * that is not blank (a session Chrome restored) stays. The bar is only cosmetic, so a failure
 * here never stops the launch.
 */
export async function replaceStartupTab(context: BrowserContext): Promise<void> {
  const pages = context.pages();
  const startup = pages[0];
  if (pages.length !== 1 || startup === undefined || startup.url() !== "about:blank") return;
  try {
    await context.newPage();
    await startup.close();
  } catch {
    // The bar stays: Chrome runs as launched, with its first tab only. A tab Chrome opened before
    // newPage failed may lack what newPage sets up (the coherent user agent), so it goes.
    for (const page of context.pages()) if (page !== startup) await page.close().catch(() => {});
  }
}
