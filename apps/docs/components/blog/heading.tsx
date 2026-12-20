"use client";

import { type ComponentProps, useEffect, useRef, useState } from "react";
import { useFigureText } from "./use-figure-text";

/**
 * A section heading of a post, with a control in the gutter that copies the link to it. The
 * control shows on hover and on keyboard focus; the heading's name stays its text alone
 * (aria-labelledby), so the control is not read as part of it.
 */
export function PostHeading({ as: Tag, id, children, ...props }: ComponentProps<"h2"> & { as: "h2" | "h3" }) {
  const t = useFigureText();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!id) return <Tag {...props}>{children}</Tag>;

  const copy = async () => {
    const url = new URL(window.location.href);
    url.hash = id;
    history.replaceState(null, "", url.hash);
    await navigator.clipboard.writeText(url.href);
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <Tag {...props} id={id} className="b-h" aria-labelledby={`${id}--text`}>
      <button type="button" className="b-anchor" onClick={copy} aria-label={t.copySection}>
        <span aria-hidden>#</span>
      </button>
      <span id={`${id}--text`}>{children}</span>
      <span className="b-anchor-note" role="status">
        {copied ? t.linkCopied : ""}
      </span>
    </Tag>
  );
}
