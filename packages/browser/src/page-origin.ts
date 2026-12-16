import type { Page } from "patchright-core";

/** How long the browser may take to say whether a popup still reaches its opener. */
export const OPENER_ASK_MS = 300;
/**
 * For tests: the browser is taken not to tell the target or the opener of a page whose URL holds
 * this text when first asked about it (`*`: every page). While it is set, the browser has
 * `UNTOLD_TEST_ASK_MS` for every other page, so only it leaves a target untold.
 */
const UNTOLD = process.env.TURNO_TEST_UNTOLD;
const UNTOLD_TEST_ASK_MS = 10_000;
const untold = new WeakMap<Page, boolean>();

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

function untoldInTest(page: Page): boolean {
  if (UNTOLD && !untold.has(page)) untold.set(page, UNTOLD === "*" || page.url().includes(UNTOLD));
  return untold.get(page) === true;
}

/** `page.opener()`: none for a page the test hook (`TURNO_TEST_UNTOLD`) covers. */
export async function pageOpener(page: Page): Promise<Page | null> {
  return untoldInTest(page) ? null : page.opener();
}

/** What Chrome's browser process says of a page's target: its id, its opener's, and its reach. */
interface TargetInfo {
  targetId: string;
  openerId?: string;
  canAccessOpener?: boolean;
}

/**
 * `page`'s target as Chrome's browser process tells it (`Target.getTargetInfo`), so a renderer
 * that is not free does not hold the answer; undefined when it does not say in time or cannot.
 * The protocol session it opens is closed once it answers or its time is up, whichever comes first.
 */
export async function targetInfo(page: Page, ms = OPENER_ASK_MS): Promise<TargetInfo | undefined> {
  if (untoldInTest(page)) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const session = page
    .context()
    .newCDPSession(page)
    .catch(() => undefined);
  const close = () => void session.then((cdp) => cdp?.detach().catch(() => {}));
  const ask = session
    .then((cdp) => cdp?.send("Target.getTargetInfo"))
    .then((r) => (r as { targetInfo?: TargetInfo } | undefined)?.targetInfo)
    .catch(() => undefined);
  try {
    return await Promise.race([
      ask,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), UNTOLD ? UNTOLD_TEST_ASK_MS : ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    close();
  }
}

/**
 * Whether `page` still reaches its opener (`window.opener`): false once COOP or `noopener` cut it
 * off, undefined when the browser does not say in time or cannot (`targetInfo`).
 */
export async function reachesOpener(page: Page): Promise<boolean | undefined> {
  const info = await targetInfo(page);
  return info ? info.canAccessOpener === true : undefined;
}
