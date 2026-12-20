import { type ReactNode, useId } from "react";
import s from "./diagram.module.css";

/**
 * The frame every docs diagram shares: the title in the serif, a visually hidden description
 * that says in words what the drawing shows, then the drawing. The children enter in turn when
 * the figure scrolls into view (tb-stg); with `bars`, its tb-grow bars grow from zero (tb-bars).
 * `palette` puts the whole figure in an identity's colors (tb-pal-s, tb-pal-w, tb-pal-p).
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
  const id = useId();
  const classes = ["not-prose", "tb-stg", s.fig];
  if (bars) classes.push("tb-bars");
  if (palette) classes.push(palette);
  return (
    <figure className={classes.join(" ")} aria-labelledby={`${id}-t`} aria-describedby={description ? `${id}-d` : undefined}>
      <div id={`${id}-t`} className={s.fk}>
        {title}
      </div>
      {description ? (
        <p id={`${id}-d`} className={s.sr}>
          {description}
        </p>
      ) : null}
      {children}
    </figure>
  );
}
