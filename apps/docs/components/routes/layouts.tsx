import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { HomeLayout } from "fumadocs-ui/layouts/home";
import type { ReactNode } from "react";
import { AreaTabs } from "@/components/docs/area-tabs";
import { DocsSubnav, NoNavTitle } from "@/components/site/docs-chrome";
import { SiteFooter } from "@/components/site/site-footer";
import { SiteHeader } from "@/components/site/site-header";
import { areaLists } from "@/lib/areas";
import { localePath, REPO, siteLinks } from "@/lib/layout.shared";
import { latestReleases } from "@/lib/releases";
import { source } from "@/lib/source";

const AREAS_LABEL: Record<string, string> = { en: "Documentation areas", es: "Secciones de la documentación" };

/** The site header and footer around a layout: the same two on every page. */
function SiteChrome({ lang, children }: { lang: string; children: ReactNode }) {
  const links = siteLinks(lang);
  return (
    <>
      <SiteHeader lang={lang} home={localePath(lang, "/")} links={links} latest={latestReleases(lang)} repo={REPO} />
      {children}
      <SiteFooter lang={lang} links={links} repo={REPO} />
    </>
  );
}

/** The layout of the landing pages and the blog. Fumadocs' own header is off: the site header replaces it. */
export function HomeLayoutView({ lang, children }: { lang: string; children: ReactNode }) {
  return (
    <SiteChrome lang={lang}>
      <HomeLayout nav={{ enabled: false }}>{children}</HomeLayout>
    </SiteChrome>
  );
}

/**
 * The layout of /docs and /releases: one page tree, so both share the sidebar and the search. The
 * site header holds the wordmark, the search, GitHub, the theme and the language, so the sidebar
 * leaves them out; its header slot is the bar that opens the page tree on small screens.
 */
export function DocsLayoutView({ lang, children }: { lang: string; children: ReactNode }) {
  const tree = source.getPageTree(lang);
  return (
    <SiteChrome lang={lang}>
      <DocsLayout
        tree={tree}
        // The areas are folders; AreaTabs shows them as a list instead of Fumadocs' dropdown.
        tabs={false}
        searchToggle={{ enabled: false }}
        themeSwitch={{ enabled: false }}
        slots={{ navTitle: NoNavTitle, header: DocsSubnav, languageSelect: false }}
        sidebar={{
          banner: <AreaTabs lists={areaLists(tree, lang)} prefix={localePath(lang, "")} label={AREAS_LABEL[lang] ?? AREAS_LABEL.en!} />,
        }}
      >
        {/* The light behind the top of every docs page, under the sidebar, the page and the rail. */}
        <div aria-hidden className="tb-veil d-veil" />
        {children}
      </DocsLayout>
    </SiteChrome>
  );
}
