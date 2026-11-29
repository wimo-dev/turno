"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The quiet actions of a post, on its meta line: copy its link, copy it as Markdown (the `.md`
 * twin that llms.txt also serves), its source file on GitHub and the blog's feed.
 */
export function PostActions({ url, source, feed }: { url: string; source: string; feed: string }) {
  const [done, setDone] = useState<"link" | "markdown" | undefined>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flash = (what: "link" | "markdown") => {
    setDone(what);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(undefined), 1600);
  };
  const copyLink = async () => {
    await navigator.clipboard.writeText(new URL(url, window.location.href).href);
    flash("link");
  };
  const copyMarkdown = async () => {
    // A promise of the text keeps Safari's clipboard permission across the fetch.
    const text = fetch(`${url}.md`).then((res) => res.text());
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
    flash("markdown");
  };

  return (
    <div className="b-actions">
      <button type="button" className="b-action" onClick={copyLink} aria-live="polite">
        {done === "link" ? "Link copied" : "Copy link"}
      </button>
      <button type="button" className="b-action" onClick={copyMarkdown} aria-live="polite">
        {done === "markdown" ? "Markdown copied" : "Copy as Markdown"}
      </button>
      <a className="b-action" href={source} rel="noreferrer noopener" target="_blank">
        View source<span aria-hidden> ↗</span>
      </a>
      <a className="b-action" href={feed} type="application/atom+xml">
        Feed
      </a>
    </div>
  );
}
