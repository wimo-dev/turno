"use client";

import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import { type ComponentProps, type HTMLAttributes, isValidElement, type ReactNode, useEffect, useRef, useState } from "react";

/*
 * The code blocks of the docs in the canvas look, on Fumadocs' CodeBlock: a command or a file is
 * the dark block (.cb) with three dots, a label and a Copy button in its bar; what a command
 * prints (a `text` fence) is the light block (.out), with its title as the label when it has one.
 * Styles: app/docs-theme.css. The blog has its own (components/blog/code-block.tsx).
 */

const COPY: Record<string, { copy: string; copied: string }> = {
  en: { copy: "Copy", copied: "Copied" },
  es: { copy: "Copiar", copied: "Copiado" },
};

const SHELLS = new Set(["sh", "bash", "shell", "shellscript", "zsh", "console"]);
const TEXT = new Set(["text", "plaintext", "txt"]);

/** A Copy button in the canvas look; it copies the block it sits in, as Fumadocs' own button does. */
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
 * A code block of the docs: `cb` is the dark block with the dots, `out` the light one. Shared by
 * the fenced blocks (DocsPre) and the terminal recordings (components/recording.tsx).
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
      {children}
    </CodeBlock>
  );
}

/**
 * The `pre` of a fenced block, as Shiki rendered it. The language comes from the class that
 * lib/source.ts adds to its <code>, the label from the fence's title when it has one.
 */
export function DocsPre({ title, icon: _icon, children, ...props }: ComponentProps<"pre"> & { title?: string; icon?: unknown }) {
  const lang = languageOf(children);
  const out = lang === undefined || TEXT.has(lang);
  const label = out || lang === undefined ? title : (title ?? (SHELLS.has(lang) ? "terminal" : lang));
  return (
    <CodeFrame {...(props as ComponentProps<"figure">)} kind={out ? "out" : "cb"} title={label}>
      <Pre>{children}</Pre>
    </CodeFrame>
  );
}

function languageOf(children: ReactNode): string | undefined {
  if (!isValidElement<{ className?: string }>(children)) return undefined;
  return /(?:^|\s)language-(\S+)/.exec(children.props.className ?? "")?.[1];
}
