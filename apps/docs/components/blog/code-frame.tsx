"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { useScrollEdges } from "./scroll-edges";
import { useFigureText } from "./use-figure-text";

/**
 * A code block of a post, around the <pre> that Shiki rendered, as the canvas's dark block: the
 * three dots, the file name and the language in its bar, a copy button, and a wrap toggle for a block wider than the column. Code
 * scrolls sideways by default, so a line never breaks inside an identifier; wrapping is the
 * reader's choice. The copy leaves out the lines a diff removes and, in a shell block, the `$`
 * of a prompt. Styles: app/blog.css.
 */
export function CodeFrame({ title, language, shell, className, children }: { title?: string; language?: string; shell: boolean; className?: string; children: ReactNode }) {
  const t = useFigureText();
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
    <figure className="b-code tb-cb not-fumadocs-codeblock" data-edges="" data-wrap={wrap ? "" : undefined}>
      <div className="b-code-head tb-cbh">
        <span className="tb-cbd" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="b-code-title">
          {title ? <FilePath path={title} /> : null}
          {language ? <span className="b-code-lang">{language}</span> : null}
        </span>
        <button type="button" className="tb-cpy b-code-btn b-code-wrap" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
          {t.wrap}
        </button>
        <button type="button" className="tb-cpy b-code-btn" onClick={copy} aria-live="polite" data-copied={copied ? "" : undefined}>
          {copied ? t.copied : t.copy}
        </button>
      </div>
      <div className="b-code-body">
        <div ref={scrollRef} className="b-code-scroll" role="region" aria-label={title ? `${t.code}: ${title}` : language ? `${t.code}: ${language}` : t.code}>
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
 * while that one shows. A file name wider than the whole row keeps its end. Screen readers get
 * the path once, as written; the parts are hidden from them and carry the path on hover.
 */
function FilePath({ path }: { path: string }) {
  // A folder path ("bench/results/") ends with its last folder, slash kept, as if it were the file.
  const trimmed = path.replace(/\/+$/, "");
  const folders = trimmed.split("/");
  const file = `${folders.pop() ?? ""}${path.slice(trimmed.length)}`;
  const parts = [...folders.map((folder) => `${folder}/`), file];
  return (
    <>
      <span className="tb-sr">{path}</span>
      <span className="b-code-path" aria-hidden="true" title={path}>
        {parts
          .map((part, i) => {
            const more = i > 0 ? <span className="b-code-more">…/</span> : null;
            return i === parts.length - 1 ? (
              // Laid out right to left so an ellipsis takes the start, the text itself kept left to right.
              <span key={`${i}:${part}`} className="b-code-part b-code-file">
                <span dir="ltr">
                  {more}
                  {part}
                </span>
              </span>
            ) : (
              <span key={`${i}:${part}`} className="b-code-part">
                {more}
                {part}
              </span>
            );
          })
          .reverse()}
      </span>
    </>
  );
}
