import type { ReactNode } from "react";
import { ZoomImage } from "./zoom";

/** How wide a figure of the blog runs: the text column, out into the margin, or the whole page. */
export type FigureSize = "text" | "wide" | "full";

/** The caption every figure of the blog shares; the blog layout numbers the label ("FIG. 1"). */
export function Caption({ children }: { children?: ReactNode }) {
  if (children === undefined || children === null || children === "") return null;
  return (
    <figcaption className="b-caption">
      <span className="b-caption-label" />
      <span className="b-caption-text">{children}</span>
    </figcaption>
  );
}

/** The width a component asks the layout for, checked so a typo fails the build instead of the page. */
export function sizeOf(component: string, size: FigureSize | undefined): FigureSize {
  if (size === undefined) return "text";
  if (size === "text" || size === "wide" || size === "full") return size;
  throw new Error(`<${component}> size must be "text", "wide" or "full", got "${String(size)}"`);
}

/** A whole number of pixels above zero, as `width` and `height` must be so the page does not move. */
export function pixels(component: string, field: string, value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  throw new Error(`<${component}> ${field} must be the image's size in pixels, a whole number above 0, got ${JSON.stringify(value)}`);
}

/**
 * An image, or any drawing made of HTML or SVG, as a numbered figure of a post:
 *
 *   <Figure
 *     src="/blog/faster-snapshots/tree.png"
 *     dark="/blog/faster-snapshots/tree-dark.png"
 *     alt="The accessibility tree of the page, 412 nodes, folded to 96"
 *     width={1645}
 *     height={1155}
 *     size="wide"
 *     caption="The same page before and after folding."
 *   />
 *
 * An image opens at full size with a click, Enter or Space, in a dialog that shows the caption
 * too. `width` and `height` are the image's pixels, so its place is kept while it loads; `dark`
 * is the same image for the dark theme, at the same size. With children instead of `src`, the
 * children are the figure (a diagram in HTML), in the same frame and with the same caption:
 *
 *   <Figure caption="Where a request goes.">
 *     <div className="...">...</div>
 *   </Figure>
 *
 * `caption` is text or JSX. `size` is "text" (the default), "wide" or "full"; the blog layout
 * draws each. `frame={false}` drops the hairline around it.
 */
export function Figure({
  src,
  dark,
  alt,
  width,
  height,
  caption,
  size,
  frame = true,
  children,
}: {
  src?: string;
  dark?: string;
  alt?: string;
  width?: number;
  height?: number;
  caption?: ReactNode;
  size?: FigureSize;
  frame?: boolean;
  children?: ReactNode;
}) {
  const layout = sizeOf("Figure", size);
  if (src !== undefined && children !== undefined) throw new Error(`<Figure src="${src}"> takes src or children, not both`);
  if (src === undefined && children === undefined) throw new Error("<Figure> needs src (an image) or children (a drawing)");

  let body: ReactNode = children;
  if (src !== undefined) {
    if (typeof alt !== "string" || !alt.trim()) throw new Error(`<Figure src="${src}"> alt is required: what the image shows, in a sentence`);
    body = (
      <ZoomImage
        src={src}
        dark={dark}
        alt={alt}
        width={pixels("Figure", "width", width)}
        height={pixels("Figure", "height", height)}
        caption={caption}
      />
    );
  }

  return (
    <figure className="b-figure not-prose" data-width={layout} data-frame={frame ? "" : undefined} data-kind={src ? "image" : "drawing"}>
      <div className="b-figure-body">{body}</div>
      <Caption>{caption}</Caption>
    </figure>
  );
}
