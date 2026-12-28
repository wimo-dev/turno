import type { CSSProperties, ReactNode } from "react";

/**
 * The identity mark: a lit sphere in the colors of the identity (--a, --a2, --a3, so it follows
 * data-id and the theme), the dial that keeps turning around it and the agent's cursor inside.
 * It carries the dial from 64 px up and the cursor from 32 px up; below 24 px it has no glow. "s"
 * (28 px) and "l" (188 px) are the two fixed sizes, with their own shadows. Anything passed as
 * children sits at its center (a contributor's picture or initial). Styles: app/brand.css (tb-orb).
 */
export function Orb({
  size = "s",
  dial,
  cursor,
  className,
  children,
}: {
  size?: "s" | "l" | number;
  dial?: boolean;
  cursor?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const px = size === "s" ? 28 : size === "l" ? 188 : size;
  const classes = ["tb-orb"];
  if (size === "s") classes.push("tb-orb-s");
  else if (size === "l") classes.push("tb-orb-l");
  else if (px < 24) classes.push("tb-orb-flat");
  if (className) classes.push(className);
  const style = typeof size === "number" ? ({ "--tb-orb-size": `${size}px` } as CSSProperties) : undefined;
  return (
    <span aria-hidden="true" className={classes.join(" ")} style={style}>
      {(dial ?? px >= 64) ? <i className="tb-dial" /> : null}
      {(cursor ?? px >= 32) ? <OrbCursor /> : null}
      {children}
    </span>
  );
}

function OrbCursor() {
  return (
    <svg className="tb-orb-cursor" viewBox="0 0 20 22" focusable="false">
      <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" fill="#fff" stroke="rgba(10,6,32,.35)" strokeWidth=".6" strokeLinejoin="round" />
    </svg>
  );
}
