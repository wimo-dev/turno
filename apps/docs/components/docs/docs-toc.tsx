"use client";

import { TOCItem } from "fumadocs-core/toc";
import { TOCScrollArea, useItems } from "fumadocs-ui/components/toc";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import type { TOCProps } from "fumadocs-ui/layouts/docs/page/slots/toc";

const TEXT: Record<string, { title: string; label: string }> = {
  en: { title: "on this page", label: "On this page" },
  es: { title: "en esta página", label: "En esta página" },
};

/**
 * The rail of a docs page, in DocsPage's `toc.main` slot: the canvas's "on this page" card, with
 * the count of headings, a square before each one, the current one on the accent's tint and the
 * ones already read with a half filled square. Fumadocs' anchor observer says which headings are
 * on screen; the first of them is the current one. Below 1280 px the rail is hidden and
 * Fumadocs' popover under the header takes its place (app/docs-theme.css).
 */
export function DocsToc(_props: TOCProps) {
  const items = useItems();
  const t = TEXT[useI18n().locale ?? "en"] ?? TEXT.en!;
  if (items.length === 0) return <div id="nd-toc-placeholder" />;
  const at = items.findIndex((item) => item.active);

  return (
    <div id="nd-toc">
      <nav aria-label={t.label} className="d-toc">
        <p className="d-toc-head">
          <span>{t.title}</span>
          <span aria-hidden>{items.length}</span>
        </p>
        <TOCScrollArea className="d-toc-list">
          {items.map((item, i) => {
            const on = i === at ? "y" : at !== -1 && i < at ? "d" : "n";
            return (
              <TOCItem
                key={item.original.url}
                href={item.original.url}
                className="d-ti"
                data-on={on}
                data-depth={item.original.depth}
                aria-current={on === "y" ? "location" : undefined}
              >
                <i aria-hidden />
                <span>{item.original.title}</span>
              </TOCItem>
            );
          })}
        </TOCScrollArea>
      </nav>
    </div>
  );
}
