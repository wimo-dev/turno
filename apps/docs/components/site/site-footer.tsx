import Link from "next/link";
import { Orb } from "@/components/brand/orb";
import { Wordmark } from "@/components/brand/wordmark";
import { localePath, type SiteLink } from "@/lib/layout.shared";
import s from "./site-footer.module.css";

const TEXT: Record<string, { browserDocs: string; license: string }> = {
  en: { browserDocs: "turno browser docs", license: "Apache-2.0 license" },
  es: { browserDocs: "Documentación de turno browser", license: "Licencia Apache-2.0" },
};

/**
 * The footer of every page, from the .foot of the docs, releases and blog boards: the orb and the
 * wordmark, then the two tools, the sections with the turno browser docs after the docs, GitHub
 * and the repository's license (its LICENSE file, Apache License 2.0).
 */
export function SiteFooter({ lang, links, repo }: { lang: string; links: SiteLink[]; repo: string }) {
  const t = TEXT[lang] ?? TEXT.en!;
  const sections = links.filter((link) => link.key === "docs" || link.key === "releases" || link.key === "blog");
  return (
    <footer className={s.foot}>
      <span className={s.brand}>
        <Orb size={18} />
        <Wordmark />
      </span>
      <span className={s.space} />
      {/* No prefetch: each page would preload styles of pages the reader may never open. */}
      <Link href={localePath(lang, "/")} prefetch={false}>
        turno
      </Link>
      <Link href={localePath(lang, "/browser")} prefetch={false}>
        turno browser
      </Link>
      {sections.flatMap((link) => [
        <Link key={link.key} href={link.url} prefetch={false}>
          {link.text}
        </Link>,
        link.key === "docs" ? (
          <Link key="browser-docs" href={localePath(lang, "/docs/browser")} prefetch={false}>
            {t.browserDocs}
          </Link>
        ) : null,
      ])}
      <a href={repo}>GitHub</a>
      <a href={`${repo}/blob/main/LICENSE`}>{t.license}</a>
    </footer>
  );
}
