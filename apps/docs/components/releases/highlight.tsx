import Link from "next/link";
import type { ReactNode } from "react";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * One headline feature of a release:
 *
 *   <Highlight area="Gateway" title="Each folder sees only its servers" href="/docs/concepts/folder-rules" more="Folder rules">
 *   Two or three lines on what it does for the reader.
 *
 *   ```toml title="~/.config/turno/config.toml"
 *   ...
 *   ```
 *   </Highlight>
 *
 * Drawn as a card: `area` is a mono tag (CLI, Gateway, Browser, Accounts, Docs)
 * after the orb's dot, the title in the display face, the body in the card, and the way to the docs
 * across its foot. On wide screens the first figure moves beside the text.
 */
export function Highlight({
  area,
  title,
  href,
  more = "How it works",
  children,
}: {
  area: string;
  title: string;
  href?: string;
  more?: string;
  children?: ReactNode;
}) {
  return (
    <section className="d-hl">
      <p className="d-hl-area">
        <i aria-hidden />
        {area}
      </p>
      <h3 className="d-hl-title">{openHyphens(title)}</h3>
      <div className="d-hl-body">{children}</div>
      {href ? (
        <Link href={href} className="d-hl-more">
          {more}
          <span aria-hidden>→</span>
        </Link>
      ) : null}
    </section>
  );
}
