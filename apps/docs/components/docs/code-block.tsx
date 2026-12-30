"use client";

import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import { type ComponentProps, type HTMLAttributes, type ReactNode, useEffect, useRef, useState } from "react";

/*
 * The code blocks of the docs, on Fumadocs' CodeBlock: a command or a file is
 * the dark block with three dots, a label and a Copy button in its bar; what a command
 * prints (a `text` fence) is the light block, with its title as the label when it has one.
 * docs-pre.tsx picks between them. Styles: app/docs-theme.css. The blog has its own
 * (components/blog/code-block.tsx).
 */

const COPY: Record<string, { copy: string; copied: string }> = {
  en: { copy: "Copy", copied: "Copied" },
  es: { copy: "Copiar", copied: "Copiado" },
};

/** A Copy button for a code block; it copies the block it sits in, as Fumadocs' own button does. */
export function CopyCode({ text }: { text?: string }) {
  const t = COPY[useI18n().locale ?? "en"] ?? COPY.en!;
  const ref = useRef<HTMLButtonElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const onClick = () => {
    const value = text ?? blockText(ref.current);
    if (value === undefined) return;
    navigator.clipboard.writeText(value).then(
      () => setCopied(true),
      () => undefined,
    );
  };
  return (
    <button ref={ref} type="button" className="tb-cpy d-cpy" aria-live="polite" onClick={onClick}>
      {copied ? t.copied : t.copy}
    </button>
  );
}

/** The text of the code block a button sits in, without the parts Fumadocs marks to leave out. */
function blockText(button: HTMLElement | null): string | undefined {
  const pre = button?.closest("figure")?.querySelector("pre");
  if (!pre) return undefined;
  const clone = pre.cloneNode(true) as HTMLElement;
  for (const node of clone.querySelectorAll(".nd-copy-ignore")) node.replaceWith("\n");
  return clone.textContent ?? "";
}

const DOTS = (
  <span aria-hidden className="tb-cbd">
    <i />
    <i />
    <i />
  </span>
);

/**
 * A code block of the docs: `cb` is the dark block with the dots, `out` the light one. Used by
 * the fenced blocks (DocsPre, in docs-pre.tsx).
 */
export function CodeFrame({
  kind,
  title,
  className,
  viewportProps,
  children,
  ...props
}: Omit<ComponentProps<"figure">, "title"> & { kind: "cb" | "out"; title?: ReactNode; viewportProps?: HTMLAttributes<HTMLElement> }) {
  return (
    <CodeBlock
      {...props}
      className={`${className ?? ""} d-code d-${kind}`}
      title={title}
      icon={kind === "cb" ? DOTS : undefined}
      allowCopy={false}
      viewportProps={viewportProps}
      Actions={({ className: place }) => (
        <div className={place}>
          <CopyCode />
        </div>
      )}
    >
      <Pre>{children}</Pre>
    </CodeBlock>
  );
}
