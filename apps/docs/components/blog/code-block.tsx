import { type ComponentProps, isValidElement, type ReactNode } from "react";
import { CodeFrame } from "./code-frame";

/** The name a reader knows for each fence language; any other shows as written. */
const LANGUAGES: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  jsonc: "JSON",
  sh: "Shell",
  bash: "Shell",
  shell: "Shell",
  shellscript: "Shell",
  zsh: "Shell",
  console: "Shell",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  md: "Markdown",
  mdx: "MDX",
  css: "CSS",
  html: "HTML",
  diff: "Diff",
  py: "Python",
  python: "Python",
  rust: "Rust",
  go: "Go",
};

const SHELLS = new Set(["sh", "bash", "shell", "shellscript", "zsh", "console"]);

/**
 * The <pre> of a post's code block, as Shiki rendered it: the language comes from the class
 * that lib/source.ts adds to its <code>, the file name from the fence (```ts title="a.ts").
 */
export function PostCode({ title, className, children }: ComponentProps<"pre"> & { title?: string; icon?: unknown }) {
  const lang = languageOf(children);
  return (
    <CodeFrame title={title} language={lang === undefined || lang === "plaintext" || lang === "text" ? undefined : (LANGUAGES[lang] ?? lang)} shell={lang !== undefined && SHELLS.has(lang)} className={className}>
      {children}
    </CodeFrame>
  );
}

function languageOf(children: ReactNode): string | undefined {
  if (!isValidElement<{ className?: string }>(children)) return undefined;
  return /(?:^|\s)language-(\S+)/.exec(children.props.className ?? "")?.[1];
}
