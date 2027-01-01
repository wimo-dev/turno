import { createRelativeLink } from "fumadocs-ui/mdx";
import { type ComponentProps, type ComponentType, isValidElement, type ReactNode } from "react";
import { getMDXComponents } from "@/components/mdx";
import type { SourcePage } from "@/lib/source";
import { source } from "@/lib/source";
import { Aside } from "./aside";
import { Bench } from "./bench";
import { PostCode } from "./code-block";
import { Compare } from "./compare";
import { Figure } from "./figure";
import { PostHeading } from "./heading";
import { PostList } from "./post-list";
import { PostTable } from "./scroll-edges";
import { openHyphensIn } from "@/components/docs/head-parts";

// The site's image, narrowed to the <img> props a Markdown image has.
const MdxImage = getMDXComponents().img as ComponentType<ComponentProps<"img">>;

/**
 * A plain Markdown image in a post: a figure in the figure frame, numbered by the CSS (FIG. 1,
 * FIG. 2, ...), with its alt text as the caption. The caption is for the eye; a screen reader
 * already has the alt text. The `b-caption` look is shared with the figure components.
 */
export function PostImage(props: ComponentProps<"img">) {
  return (
    <figure className="b-figure b-fig">
      <div className="b-figure-body">
        <MdxImage {...props} sizes="(min-width: 900px) 680px, 100vw" />
      </div>
      {props.alt ? (
        <figcaption className="b-caption" aria-hidden>
          <span className="b-caption-label" />
          <span className="b-caption-text">{props.alt}</span>
        </figcaption>
      ) : null}
    </figure>
  );
}

/** A paragraph that holds only an image is the image's figure, which cannot sit inside a <p>. */
function Paragraph({ children, ...props }: ComponentProps<"p">) {
  if (isValidElement(children) && children.type === PostImage) return children as ReactNode;
  return <p {...props}>{children}</p>;
}

/**
 * The MDX components of the blog's pages: the site's own, with the post's headings, code, tables
 * and figures. The blog's Figure, Compare, Bench and Aside are registered here and nowhere else:
 * their styles (app/blog-figures.css) load with the blog's layout only, so on another page they
 * would show unstyled. The Figure of the docs is another one (components/diagrams/frame.tsx).
 */
export function blogMDXComponents(page: SourcePage, lang: string) {
  return getMDXComponents({
    a: createRelativeLink(source, page),
    // The h2 is set in the display face, so its hyphens get their air; the h3 is in the sans.
    h2: (props: ComponentProps<"h2">) => (
      <PostHeading as="h2" {...props}>
        {openHyphensIn(props.children)}
      </PostHeading>
    ),
    h3: (props: ComponentProps<"h3">) => <PostHeading as="h3" {...props} />,
    pre: PostCode,
    table: PostTable,
    img: PostImage,
    p: Paragraph,
    // Figures and data of a post (docs/BLOG.md).
    // Their own words (labels, units, buttons) follow the page's language.
    Figure,
    Compare: (props: ComponentProps<typeof Compare>) => <Compare {...props} lang={lang} />,
    Bench: (props: ComponentProps<typeof Bench>) => <Bench {...props} lang={lang} />,
    Aside: (props: ComponentProps<typeof Aside>) => <Aside {...props} lang={lang} />,
    // The list links the posts of the reader's language.
    PostList: (props: ComponentProps<typeof PostList>) => <PostList {...props} lang={lang} />,
  });
}
