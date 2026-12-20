"use client";

import { useI18n } from "fumadocs-ui/contexts/i18n";
import { useDocsLayout } from "fumadocs-ui/layouts/docs";
import { PanelLeft } from "lucide-react";

/*
 * The parts of Fumadocs' docs layout that the site header replaces. The header holds the
 * wordmark, the search, the theme and the language, so the sidebar shows none of them; on small
 * screens the docs keep a thin bar of their own under the header, with the button that opens the
 * page tree. Styles: app/site-chrome.css.
 */

const PAGES: Record<string, string> = { en: "Pages", es: "Páginas" };

/** The sidebar's title slot: empty, the wordmark is in the site header. */
export function NoNavTitle() {
  return null;
}

/** The docs layout's header slot: below 768 px, a bar under the site header that opens the page tree. */
export function DocsSubnav() {
  const { slots } = useDocsLayout();
  const { locale } = useI18n();
  const Trigger = slots.sidebar.trigger;
  const label = PAGES[locale ?? "en"] ?? PAGES.en;
  // The visible word is the button's name (Fumadocs would name it "Open Sidebar").
  return (
    <header className="tb-subnav">
      <Trigger className="tb-subnav-trigger" aria-label={label}>
        <PanelLeft aria-hidden="true" />
        <span>{label}</span>
      </Trigger>
    </header>
  );
}
