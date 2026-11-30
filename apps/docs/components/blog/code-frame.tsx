"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { useScrollEdges } from "./scroll-edges";

/**
 * A code block of a post, around the <pre> that Shiki rendered: the file name and the language
 * over the code, a copy button, and a wrap toggle for a block wider than the column. Code
 * scrolls sideways by default, so a line never breaks inside an identifier; wrapping is the
 * reader's choice. The copy leaves out the lines a diff removes and, in a shell block, the `$`
 * of a prompt. Styles: app/blog.css.
 */
export function CodeFrame({ title, language, shell, className, children }: { title?: string; language?: string; shell: boolean; className?: string; children: ReactNode }) {
  const scrollRef = useScrollEdges<HTMLDivElement>();
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    const pre = scrollRef.current?.querySelector("pre");
    if (!pre) return;
    const lines = [...pre.querySelectorAll(".line")].filter((line) => !line.classList.contains("remove")).map((line) => line.textContent ?? "");
    const text = (shell ? lines.map((line) => line.replace(/^\$ /, "")) : lines).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <figure className="b-code not-fumadocs-codeblock" data-edges="" data-wrap={wrap ? "" : undefined}>
      <div className="b-code-head">
        <span className="b-code-title" title={title}>
          {title ? <FilePath path={title} /> : null}
        </span>
        {language ? (
          <span className="b-code-lang">
            <span>{language}</span>
          </span>
        ) : null}
        <button type="button" className="b-code-btn b-code-wrap" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
          Wrap
        </button>
        <button type="button" className="b-code-btn" onClick={copy} aria-live="polite" data-copied={copied ? "" : undefined}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="b-code-body">
        <div ref={scrollRef} className="b-code-scroll" role="region" aria-label={title ? `Code: ${title}` : language ? `Code: ${language}` : "Code"}>
          <pre className={className}>{children}</pre>
        </div>
      </div>
    </figure>
  );
}

/**
 * A file name with its folders, where the folders nearest the root give way first, a whole
 * folder at a time: "packages/browser/src/host.ts", then "…/src/host.ts", then "…/host.ts".
 * The parts are flex items in reverse order that wrap onto a hidden second line, so no script
 * measures them. Each part but the first starts with "…/", covered by the part on its left
 * while that one shows. Screen readers get the path once, as written.
 */
function FilePath({ path }: { path: string }) {
  const folders = path.split("/");
  const file = folders.pop();
  const parts = [...folders.map((folder) => `${folder}/`), file];
  return (
    <>
      <span className="b-sr">{path}</span>
      <span className="b-code-path" aria-hidden="true">
        {parts
          .map((part, i) => (
            <span key={`${i}:${part}`} className="b-code-part">
              {i > 0 ? <span className="b-code-more">…/</span> : null}
              {part}
            </span>
          ))
          .reverse()}
      </span>
    </>
  );
}
