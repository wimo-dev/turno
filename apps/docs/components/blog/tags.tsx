import type { Tag } from "@/lib/blog-frontmatter";

/**
 * The identity palette of each tag (tb-pal-* in app/brand.css), in the order the filter lists
 * them: the school palette for research and design, the work palette for benchmarks and
 * performance, the personal palette for debugging. A tag added to TAGS fails the typecheck here
 * until it has a palette.
 */
export const TAG_PALETTE: Record<Tag, "tb-pal-s" | "tb-pal-w" | "tb-pal-p"> = {
  research: "tb-pal-s",
  design: "tb-pal-s",
  benchmarks: "tb-pal-w",
  performance: "tb-pal-w",
  debugging: "tb-pal-p",
};

export const TAG_ORDER = Object.keys(TAG_PALETTE) as Tag[];

/** The palette of a post: the one of its first tag. */
export function postPalette(tags: Tag[]): string {
  return TAG_PALETTE[tags[0]!];
}

/** A tag as the canvas writes it: its name in mono, after a dot in the colors of its palette. */
export function TagChip({ tag }: { tag: Tag }) {
  return (
    <span className={`b-tg ${TAG_PALETTE[tag]}`}>
      <i aria-hidden />
      {tag}
    </span>
  );
}
