import type { ReactNode } from "react";
import { CompareView } from "./compare-view";
import { Caption, type FigureSize, pixels, sizeOf } from "./figure";
import { blogText } from "./text";

/**
 * Two screenshots of the same thing, before and after a change, as one numbered figure:
 *
 *   <Compare
 *     before="/blog/highlight-at-twice-its-place/before-headed-type.png"
 *     after="/blog/highlight-at-twice-its-place/after-headed-type.png"
 *     beforeLabel="0.12.0"
 *     afterLabel="0.12.1"
 *     alt="The sign-in form while the agent types into Username, with the blue box Chrome draws"
 *     width={1645}
 *     height={1155}
 *     caption="The same field, before and after the fix."
 *   />
 *
 * The reader drags the divider (or moves it with the arrow keys), or picks Before, Split or
 * After to see one image whole, and opens either at full size. A finger that moves up or down
 * scrolls the page; sideways it moves the divider. Without JavaScript both images show, one
 * under the other, with their labels.
 *
 * Both images have the same size, `width` by `height` pixels. `alt` says what both show; each
 * image adds its label to it. `start` is where the divider begins, in percent (50 by default).
 * `size` is "text" (the default), "wide" or "full".
 */
export function Compare({
  before,
  after,
  beforeLabel,
  afterLabel,
  alt,
  width,
  height,
  caption,
  size,
  start = 50,
  lang = "en",
}: {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  alt: string;
  width: number;
  height: number;
  caption?: ReactNode;
  size?: FigureSize;
  start?: number;
  /** The page's language, for the default labels; the blog's MDX components pass it. */
  lang?: string;
}) {
  const t = blogText(lang).figure;
  const layout = sizeOf("Compare", size);
  const which = `<Compare before="${before}">`;
  if (typeof before !== "string" || !before || typeof after !== "string" || !after) {
    throw new Error(`${which} needs both before and after, the paths of two images`);
  }
  if (typeof alt !== "string" || !alt.trim()) throw new Error(`${which} alt is required: what both images show, in a sentence`);
  if (typeof start !== "number" || !Number.isFinite(start) || start < 0 || start > 100) {
    throw new Error(`${which} start must be a number from 0 to 100, got ${JSON.stringify(start)}`);
  }

  return (
    <figure className="b-compare b-fig not-prose" data-width={layout}>
      <CompareView
        before={before}
        after={after}
        beforeLabel={beforeLabel ?? t.before}
        afterLabel={afterLabel ?? t.after}
        alt={alt}
        width={pixels("Compare", "width", width)}
        height={pixels("Compare", "height", height)}
        start={start}
        caption={caption}
      />
      <Caption>{caption}</Caption>
    </figure>
  );
}
