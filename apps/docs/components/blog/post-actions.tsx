"use client";

import { useEffect, useRef, useState } from "react";
import { blogText } from "./text";

type Action = "link" | "markdown" | "source";

/**
 * The actions of a post, as the canvas's filter buttons: copy its link, copy it as Markdown (the
 * `.md` copy that llms.txt also serves) and its source file on GitHub. `items` picks which, in
 * order: the rail has Markdown and source, the end of the post has all three.
 */
export function PostActions({ url, source, lang, items }: { url: string; source: string; lang: string; items: Action[] }) {
  const t = blogText(lang);
  const [done, setDone] = useState<{ what: Action; ok: boolean } | undefined>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flash = (what: Action, ok: boolean) => {
    setDone({ what, ok });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(undefined), 1600);
  };
  // A clipboard the browser refuses, a Markdown copy that does not load or a browser without
  // ClipboardItem: the button says so for a moment instead of failing in silence.
  const copy = async (what: Action, write: () => Promise<void>) => {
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
      const blob = text.then((body) => new Blob([body], { type: "text/plain" }));
      // Handled here too, in case the clipboard refuses before it reads the promise.
      blob.catch(() => undefined);
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    });
  const label = (what: Action, idle: string) => (done?.what === what ? (done.ok ? t.copied : t.copyFailed) : idle);

  return (
    <div className="b-actions">
      {items.map((item) =>
        item === "source" ? (
          <a key={item} className="tb-fb b-action" href={source} rel="noreferrer noopener" target="_blank">
            {t.viewSource}
            <span aria-hidden> ↗</span>
          </a>
        ) : (
          <button key={item} type="button" className="tb-fb b-action" onClick={item === "link" ? copyLink : copyMarkdown} aria-live="polite">
            {label(item, item === "link" ? t.copyLink : t.copyMarkdown)}
          </button>
        ),
      )}
    </div>
  );
}
