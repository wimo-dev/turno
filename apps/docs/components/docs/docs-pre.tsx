import { type ComponentProps, isValidElement, type ReactNode } from "react";
import { CodeFrame } from "./code-block";

const SHELLS = new Set(["sh", "bash", "shell", "shellscript", "zsh", "console"]);
const TEXT = new Set(["text", "plaintext", "txt"]);

/**
 * The `pre` of a fenced block, as Shiki rendered it. The language comes from the class that
 * lib/source.ts adds to its <code>, the label from the fence's title when it has one.
 *
 * It stays a server component: React sends a long page in rows of about 3 kB, and the <code> of
 * the block where a row fills up reaches a client component as a lazy reference, with no class
 * to read. Here it is always the element, and the frame gets its kind and label as strings.
 */
export function DocsPre({ title, icon: _icon, children, ...props }: ComponentProps<"pre"> & { title?: string; icon?: unknown }) {
  const lang = languageOf(children);
  const out = lang === undefined || TEXT.has(lang);
  const label = out || lang === undefined ? title : (title ?? (SHELLS.has(lang) ? "terminal" : lang));
  return (
    <CodeFrame {...(props as ComponentProps<"figure">)} kind={out ? "out" : "cb"} title={label}>
      {children}
    </CodeFrame>
  );
}

function languageOf(children: ReactNode): string | undefined {
  if (!isValidElement<{ className?: string }>(children)) return undefined;
  return /(?:^|\s)language-(\S+)/.exec(children.props.className ?? "")?.[1];
}
