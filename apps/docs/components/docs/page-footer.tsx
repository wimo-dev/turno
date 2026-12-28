"use client";

import { useI18n } from "fumadocs-ui/contexts/i18n";
import type { FooterProps } from "fumadocs-ui/layouts/docs/page";
import { useFooterItems } from "fumadocs-ui/utils/use-footer-items";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { openHyphensIn } from "@/components/docs/head-parts";

const TEXT: Record<string, { previous: string; next: string; label: string }> = {
  en: { previous: "previous", next: "next", label: "Pages around this one" },
  es: { previous: "anterior", next: "siguiente", label: "Páginas vecinas" },
};

/**
 * The foot of a page: the previous and next pages inside the current area (useFooterItems reads
 * the sidebar of the area the page is in), as two cards with a mono label and the
 * name in the display face, or the items the page passes instead; then what the page passes as children
 * (the edit link of components/routes/docs-page.tsx).
 */
export function PageFooter({ items, children }: FooterProps) {
  const list = useFooterItems();
  const pathname = usePathname();
  const t = TEXT[useI18n().locale ?? "en"] ?? TEXT.en!;
  const index = list.findIndex((item) => item.url === pathname);
  // Items a page passes (a release page's versions around it) replace the sidebar's, gaps included.
  const previous = items ? items.previous : index > 0 ? list[index - 1] : undefined;
  const next = items ? items.next : index !== -1 ? list[index + 1] : undefined;
  if (!previous && !next && !children) return null;

  return (
    <footer className="d-foot">
      {previous || next ? (
        <nav aria-label={t.label} className="d-pager">
          {previous ? (
            <Link href={previous.url} className="d-pager-link" rel="prev">
              <span className="d-pager-dir">
                <span aria-hidden>←</span> {t.previous}
              </span>
              <span className="d-pager-name">{openHyphensIn(previous.name)}</span>
            </Link>
          ) : (
            <span aria-hidden className="d-pager-empty" />
          )}
          {next ? (
            <Link href={next.url} className="d-pager-link d-pager-next" rel="next">
              <span className="d-pager-dir">
                {t.next} <span aria-hidden>→</span>
              </span>
              <span className="d-pager-name">{openHyphensIn(next.name)}</span>
            </Link>
          ) : (
            <span aria-hidden className="d-pager-empty" />
          )}
        </nav>
      ) : null}
      {children}
    </footer>
  );
}
