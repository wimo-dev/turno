/**
 * `turno-browser/challenge`: the challenge detector alone, for a program that drives its own
 * Playwright or patchright page and wants to know what stopped it. Nothing here starts a browser,
 * a server or an identity, and nothing loads the MCP server's dependencies.
 *
 * - `classifyChallenge(html)`: the kind of stop page some HTML shows, and the markers that said so.
 * - `classifyPage(page)`: the same for a live page, reading its frames too.
 *
 * The names and shapes here follow semver with the package.
 */
import { BLOCK_VENDORS } from "./challenge-markers.js";
import { type ChallengeKind, DESKTOP_WIDTH, RANK, readChallenge } from "./detectors.js";

export { CHALLENGE_MARKERS, type ChallengeKind, classifyChallenge } from "./detectors.js";

/** The frame methods `classifyPage` reads. A Playwright or patchright `Frame` is one as it is. */
export type ChallengeFrame = { url(): string; content(): Promise<string> };
/**
 * The page methods `classifyPage` reads. A Playwright or patchright `Page` is one as it is;
 * `viewportSize` is optional, for a page object without it.
 */
export type ChallengePage = {
  mainFrame(): ChallengeFrame;
  frames(): ChallengeFrame[];
  viewportSize?(): { width: number; height: number } | null;
};
/** A verdict, with the raw URL of the frame it came from. */
export type PageChallenge = { kind: ChallengeKind; markers: string[]; frame: string };

/** Child frames read past the main one: a page with ads can hold dozens. */
const MAX_CHILDREN = 20;
const VENDOR_MARKERS = new Set(BLOCK_VENDORS.map((v) => v.marker));

/**
 * One frame's verdict (undefined when it shows none) and whether it offers a field; undefined
 * when it detaches or does not answer in time.
 */
async function read(
  frame: ChallengeFrame,
  frameMs: number,
  width: number,
): Promise<{ found: PageChallenge | undefined; fields: boolean } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = frame.url();
    const html = await Promise.race([
      frame.content(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), frameMs);
      }),
    ]);
    if (html === undefined) return undefined;
    if (!html.trim()) return { found: undefined, fields: false };
    const { found, fields } = readChallenge(html, { width });
    return { found: found && { ...found, frame: url }, fields };
  } catch {
    // A frame can detach or navigate while it is read.
    return undefined;
  } finally {
    // A frame that never answers must not keep the caller's process alive.
    clearTimeout(timer);
  }
}

/**
 * The challenge a live page shows: the main frame's verdict, unless it rests on a bot protection
 * vendor's marks alone (a "request unsuccessful" wrapper whose challenge sits in a frame). Then
 * the highest-ranked verdict of a child frame replaces it, except a session that ended or a site that
 * is unavailable (a frame whose own server is down says nothing about the page). A captcha
 * widget on an ordinary page leaves the main verdict as it is, and a main frame that says the site
 * is unavailable gives undefined when a child frame offers a field a person sees and types into
 * (a sign-in, a search or chat box; not a consent's boxes to tick): the cost is a missed outage,
 * never a false block.
 * Reads the main frame and the first
 * 20 other frames in `page.frames()` order at once, each for at most `frameMs` (a positive number
 * of milliseconds, or it throws); a child that fails or does not answer is skipped, and a main
 * frame that does gives undefined, whatever the children show. `frame` in the result is the raw URL
 * of the frame the verdict came from. The main frame's breakpoint classes are read at the page's
 * viewport width (`page.viewportSize()`), or at 1200 pixels when the page has no viewport of its
 * own (a windowed Chrome) or no such method; child frames, whose own width is not known here, at
 * 1200. A viewport width that is not a positive finite number throws a `RangeError`.
 */
export async function classifyPage(
  page: ChallengePage,
  { frameMs = 5000 }: { frameMs?: number } = {},
): Promise<PageChallenge | undefined> {
  // A wait that is not a positive number would end every read at once and hide the challenge.
  if (!(Number.isFinite(frameMs) && frameMs > 0 && frameMs <= 2 ** 31 - 1))
    throw new RangeError(`frameMs must be a positive number of milliseconds, got ${frameMs}`);
  const main = page.mainFrame();
  const children = page
    .frames()
    .filter((f) => f !== main)
    .slice(0, MAX_CHILDREN);
  const width = page.viewportSize?.()?.width ?? DESKTOP_WIDTH;
  // A frame read throws away its error; a bad width must not turn every verdict into undefined.
  if (!(Number.isFinite(width) && width > 0))
    throw new RangeError(`the page's viewport width must be a positive finite number, got ${width}`);
  const [first, ...others] = await Promise.all([
    read(main, frameMs, width),
    ...children.map((f) => read(f, frameMs, DESKTOP_WIDTH)),
  ]);
  const top = first?.found;
  // A site that says it is down, with a form in one of its frames, is a working page.
  if (top?.kind === "unavailable" && others.some((o) => o?.fields)) return undefined;
  if (!top?.markers.every((m) => VENDOR_MARKERS.has(m))) return top;
  const rest = others.map((o) => o?.found);
  let best: PageChallenge | undefined;
  for (const child of rest) {
    // A sign-in frame on a vendor's block page does not make the block a session that ended, and
    // a frame that cannot load does not make it a site that is down.
    if (!child || child.kind === "signed-out" || child.kind === "unavailable") continue;
    if (!best || RANK[child.kind] > RANK[best.kind]) best = child;
  }
  return best ?? top;
}
