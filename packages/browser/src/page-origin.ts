import type { Page } from "patchright-core";

/** How long the browser may take to say whether a popup still reaches its opener. */
const OPENER_ASK_MS = 300;

/**
 * The origin of a document by its URL: undefined for a blank or srcdoc frame (its origin is its
 * creator's, which the URL does not say), an opaque one (`data:`), or a URL that does not parse.
 */
export function originOf(url: string): string | undefined {
  if (!url || url === "about:blank" || url === "about:srcdoc") return undefined;
  try {
    const { origin } = new URL(url);
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** Whether every frame of `page` has `origin` by its URL: then any of them is of that origin. */
export function allFramesOf(page: Page, origin: string): boolean {
  return page.frames().every((frame) => originOf(frame.url()) === origin);
}

/**
 * Whether `page` still reaches its opener (`window.opener`): false once COOP or `noopener` cut it
 * off, and when the browser does not say in time or cannot. Chrome's browser process answers
 * (`Target.getTargetInfo`), so a renderer that is not free does not hold the answer. The protocol
 * session it opens is closed once it answers or its time is up, whichever comes first.
 */
export async function reachesOpener(page: Page): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const session = page
    .context()
    .newCDPSession(page)
    .catch(() => undefined);
  const close = () => void session.then((cdp) => cdp?.detach().catch(() => {}));
  const ask = session
    .then((cdp) => cdp?.send("Target.getTargetInfo"))
    .then(
      (r) => (r as { targetInfo?: { canAccessOpener?: boolean } } | undefined)?.targetInfo?.canAccessOpener === true,
    )
    .catch(() => false);
  try {
    return await Promise.race([
      ask,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), OPENER_ASK_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    close();
  }
}
