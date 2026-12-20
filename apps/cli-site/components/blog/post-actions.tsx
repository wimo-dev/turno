"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The quiet actions of a post, on its meta line: copy its link, copy it as Markdown (the `.md`
 * twin that llms.txt also serves), its source file on GitHub and the blog's feed.
 */
export function PostActions({ url, source, feed }: { url: string; source: string; feed: string }) {
  const [done, setDone] = useState<{ what: "link" | "markdown"; ok: boolean } | undefined>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flash = (what: "link" | "markdown", ok: boolean) => {
    setDone({ what, ok });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(undefined), 1600);
  };
  // A clipboard the browser refuses, a Markdown twin that does not load or a browser without
  // ClipboardItem: the button says so for a moment instead of failing in silence.
  const copy = async (what: "link" | "markdown", write: () => Promise<void>) => {
    try {
      await write();
      flash(what, true);
    } catch {
      flash(what, false);
    }
  };
  const copyLink = () => copy("link", () => navigator.clipboard.writeText(new URL(url, window.location.href).href));
  const copyMarkdown = () =>
    copy("markdown", async () => {
      if (typeof ClipboardItem === "undefined") throw new Error("ClipboardItem is not available");
      // A promise of the text keeps Safari's clipboard permission across the fetch.
      const text = fetch(`${url}.md`).then((res) => {
        if (!res.ok) throw new Error(`${url}.md answered ${res.status}`);
        return res.text();
      });
      const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
      // Handled here too, in case the clipboard refuses before it reads the promise.
      blob.catch(() => undefined);
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    });
  const label = (what: "link" | "markdown", idle: string, copied: string) =>
    done?.what === what ? (done.ok ? copied : "Copy failed") : idle;

  return (
    <div className="b-actions">
      <button type="button" className="b-action" onClick={copyLink} aria-live="polite">
        {label("link", "Copy link", "Link copied")}
      </button>
      <button type="button" className="b-action" onClick={copyMarkdown} aria-live="polite">
        {label("markdown", "Copy as Markdown", "Markdown copied")}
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
