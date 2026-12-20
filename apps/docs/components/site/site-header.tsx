"use client";

import { useSearchContext } from "fumadocs-ui/contexts/search";
import { LanguageSelect, LanguageSelectText } from "fumadocs-ui/layouts/shared/slots/language-select";
import { ThemeSwitch } from "fumadocs-ui/layouts/shared/slots/theme-switch";
import { Languages, Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { Orb } from "@/components/brand/orb";
import { Wordmark } from "@/components/brand/wordmark";
import type { SiteLink, SiteLinkKey } from "@/lib/layout.shared";
import { withoutPrefix } from "@/lib/products";
import { PRODUCTS, type Product } from "@/lib/release-frontmatter";
import { currentProduct, ProductSwitch } from "./product-switch";
import s from "./site-header.module.css";

/*
 * The header of every page: the orb and the wordmark at the
 * left with the switch between the two tools, the search notch hanging from the top edge, and at
 * the right the version chip, the sections, GitHub, the theme and the language. As the window
 * narrows, Reference and Troubleshooting move into the menu first (below 1280 px), then
 * everything but the wordmark and the search does (below 900 px). Styles: site-header.module.css.
 */

const COPY: Record<string, { search: string; menu: string; site: string; github: string; latest: string }> = {
  en: { search: "Search the docs", menu: "Menu", site: "Site", github: "turno on GitHub", latest: "Latest release" },
  es: { search: "Buscar en la documentación", menu: "Menú", site: "Sitio", github: "turno en GitHub", latest: "Última versión" },
};

/** The sections that give way first when the bar runs out of room: they stay in the menu. */
const FOLD_FIRST = new Set<SiteLinkKey>(["reference", "troubleshooting"]);

export type LatestReleases = Partial<Record<Product, { version: string; url: string }>>;

export interface SiteHeaderProps {
  lang: string;
  /** The home page of the language: "/" or "/es". */
  home: string;
  links: SiteLink[];
  latest: LatestReleases;
  repo: string;
}

/** The link of the section a path is in: the longest one that holds it, so Reference wins over Docs. */
function currentLink(pathname: string, links: SiteLink[]): SiteLink | undefined {
  return links
    .filter((link) => pathname === link.url || pathname.startsWith(`${link.url}/`))
    .sort((a, b) => b.url.length - a.url.length)[0];
}

export function SiteHeader({ lang, home, links, latest, repo }: SiteHeaderProps) {
  const t = COPY[lang] ?? COPY.en!;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const bar = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  const product = currentProduct(withoutPrefix(pathname, home === "/" ? "" : home));
  // The chip shows the tool the page is about; turno browser where the page is about both.
  const chipProduct: Product = product === "turno" ? "cli" : "browser";
  const chip = latest[chipProduct];
  const active = currentLink(pathname, links);

  // A new page closes the menu: the path is what changes.
  useEffect(() => setOpen(false), [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      toggle.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (bar.current && !bar.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const versionChip = chip ? (
    <Link href={chip.url} prefetch={false} className="tb-ver" aria-label={`${t.latest}: ${PRODUCTS[chipProduct].name} ${chip.version}`}>
      <i aria-hidden="true" />
      {chip.version}
    </Link>
  ) : null;
  const linkProps = (link: SiteLink) => ({
    href: link.url,
    prefetch: false,
    "aria-current": active === link ? (pathname === link.url ? ("page" as const) : ("true" as const)) : undefined,
  });

  return (
    <header ref={bar} className={s.bar}>
      <div className={s.row}>
        <div className={s.start}>
          {/* No prefetch: the home page's own styles would be preloaded on every other page. */}
          <Link href={home} prefetch={false} className={s.brand}>
            <Orb size="s" />
            <Wordmark className={s.wordmark} />
          </Link>
          <ProductSwitch lang={lang} home={home} className={s.wide} />
        </div>
        <SearchNotch label={t.search} />
        <div className={s.end}>
          <nav aria-label={t.site} className={`${s.nav} ${s.wide}`}>
            {versionChip}
            {links.map((link) => (
              <Link key={link.key} {...linkProps(link)} className={FOLD_FIRST.has(link.key) ? `tb-tl ${s.full}` : "tb-tl"}>
                {link.text}
              </Link>
            ))}
          </nav>
          <div className={`${s.tools} ${s.wide}`}>
            <GitHubLink repo={repo} label={t.github} />
            <ThemeSwitch className={s.theme} />
            <LanguageSelect className={`tb-ib ${s.language}`}>
              <Languages aria-hidden="true" className={s.icon} />
            </LanguageSelect>
          </div>
          <button
            ref={toggle}
            type="button"
            className={`tb-ib ${s.menuButton}`}
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t.menu}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? <X aria-hidden="true" className={s.icon} /> : <Menu aria-hidden="true" className={s.icon} />}
          </button>
        </div>
      </div>
      <div id={panelId} className={s.panel} hidden={!open}>
        <ProductSwitch lang={lang} home={home} className={s.panelProducts} />
        <nav aria-label={t.menu} className={s.panelLinks}>
          {links.map((link) => (
            <Link key={link.key} {...linkProps(link)} className={`tb-tl ${s.panelLink}`}>
              {link.text}
            </Link>
          ))}
        </nav>
        <div className={s.panelTools}>
          {versionChip}
          <GitHubLink repo={repo} label={t.github} />
          <ThemeSwitch className={s.theme} />
          <LanguageSelect className={s.panelLanguage}>
            <Languages aria-hidden="true" className={s.icon} />
            <LanguageSelectText />
          </LanguageSelect>
        </div>
      </div>
    </header>
  );
}

/** The search, as a black notch hanging from the top edge: it opens Fumadocs' search dialog. */
function SearchNotch({ label }: { label: string }) {
  const { enabled, hotKey, setOpenSearch } = useSearchContext();
  if (!enabled) return <span className={s.notchSpace} />;
  return (
    <button type="button" className={s.notch} aria-label={label} onClick={() => setOpenSearch(true)}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <circle cx="7" cy="7" r="4.6" />
        <path d="m10.6 10.6 3.4 3.4" />
      </svg>
      <span className={s.notchText}>{label}</span>
      <kbd className={`tb-kbd ${s.notchKbd}`}>
        {hotKey.map((key, i) => (
          <Fragment key={i}>{key.display}</Fragment>
        ))}
      </kbd>
    </button>
  );
}

/** The GitHub mark is a trademark of GitHub, Inc., shown only to link to the repository (see THIRD_PARTY_NOTICES.md). */
function GitHubLink({ repo, label }: { repo: string; label: string }) {
  return (
    <a className="tb-ib" href={repo} aria-label={label}>
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 16 16" fill="currentColor">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
    </a>
  );
}
