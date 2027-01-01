import { type ReactNode, useId } from "react";
import s from "./diagram.module.css";
import k from "./kit.module.css";
import { type Identity, paletteOf, say, type Words } from "./parts";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * The card both frames draw: the title in the display face, a description in words that only
 * assistive technology reads, the drawing, and the note under it. The description is a paragraph
 * in the reading order, between the title and the drawing, so it is read once: an aria-describedby
 * to it would make some screen readers say it again. The children enter in turn when the figure
 * scrolls into view (tb-stg).
 */
function Card({
  title,
  description,
  note,
  classes,
  titleClass,
  children,
}: {
  title: string;
  description?: string;
  note?: Words;
  classes: (string | undefined)[];
  titleClass?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <figure className={["not-prose", "tb-stg", ...classes].filter(Boolean).join(" ")} aria-labelledby={`${id}-t`}>
      <div id={`${id}-t`} className={titleClass}>
        {openHyphens(title)}
      </div>
      {description ? <p className="tb-sr">{description}</p> : null}
      {children}
      {note ? <p className={k.note}>{say(note)}</p> : null}
    </figure>
  );
}

/**
 * The frame of a docs figure. Every word comes from the page that shows it, so a page in another
 * language passes its own: `title` says the idea, `description` says in two or three sentences
 * what the drawing says, in its order, and `note` is a visible line under the drawing, for what
 * holds only under a condition. `identity` puts the figure in that identity's colors. Inside go
 * the pieces of the kit: Handoff, Boundary, Choice, States, TimeScale, Sessions, Matrix, Anatomy or
 * Presence.
 * Its styles are all in kit.module.css: it shares no class with DiagramFrame, so the order the two
 * stylesheets load in does not matter.
 */
export function Figure({
  title,
  description,
  note,
  identity,
  children,
}: {
  title: string;
  description: string;
  note?: Words;
  identity?: Identity;
  children: ReactNode;
}) {
  return (
    <Card title={title} description={description} note={note} titleClass={k.title} classes={[k.figure, identity && paletteOf(identity)]}>
      {children}
    </Card>
  );
}

/**
 * The frame of the diagrams that carry their own words. With `bars`, its tb-grow bars grow from
 * zero (tb-bars). `palette` puts the whole figure in an identity's colors (tb-pal-w, tb-pal-p,
 * tb-pal-c). A new figure uses Figure.
 */
export function DiagramFrame({
  title,
  description,
  bars,
  palette,
  children,
}: {
  title: string;
  description?: string;
  bars?: boolean;
  palette?: string;
  children: ReactNode;
}) {
  return (
    <Card title={title} description={description} titleClass={s.fk} classes={[s.fig, bars ? "tb-bars" : undefined, palette]}>
      {children}
    </Card>
  );
}
