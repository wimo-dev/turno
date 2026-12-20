import Link from "next/link";
import { Orb } from "@/components/brand/orb";
import { Wordmark } from "@/components/brand/wordmark";
import { cliSiteHome, type SiteLink } from "@/lib/layout.shared";
import s from "./site-footer.module.css";

type Sibling = { before: string; name: string; after: string; host: string };

const TEXT: Record<string, { license: string; sibling: Sibling }> = {
  en: {
    license: "Apache-2.0 license",
    sibling: {
      before: "From the same project: ",
      name: "turno CLI",
      after: " keeps a coding agent's session and context when you switch between your own accounts.",
      host: "turno-cli.wimo.dev",
    },
  },
  es: {
    license: "Licencia Apache-2.0",
    sibling: {
      before: "Del mismo proyecto: ",
      name: "turno CLI",
      after: " conserva la sesión y el contexto de tu agente cuando cambias entre tus propias cuentas.",
      host: "turno-cli.wimo.dev",
    },
  },
};

/**
 * The footer of every page: the orb and the turno browser wordmark, the sections, GitHub and the
 * repository's license (its LICENSE file, Apache License 2.0), then one quiet line, a single link,
 * to the site of turno, the sibling tool.
 */
export function SiteFooter({ lang, links, repo }: { lang: string; links: SiteLink[]; repo: string }) {
  const t = TEXT[lang] ?? TEXT.en!;
  const sections = links.filter((link) => link.key === "docs" || link.key === "releases" || link.key === "blog");
  return (
    <footer className={s.foot}>
      <span className={s.brand}>
        <Orb size={18} />
        <Wordmark product="browser" />
      </span>
      <span className={s.space} />
      {/* No prefetch: each page would preload styles of pages the reader may never open. */}
      {sections.map((link) => (
        <Link key={link.key} href={link.url} prefetch={false}>
          {link.text}
        </Link>
      ))}
      <a href={repo}>GitHub</a>
      <a href={`${repo}/blob/main/LICENSE`}>{t.license}</a>
      <p className={s.sibling}>
        <a href={cliSiteHome(lang)}>
          {t.sibling.before}
          <strong>{t.sibling.name}</strong>
          {t.sibling.after} <span className={s.siblingHost}>{t.sibling.host}</span>
        </a>
      </p>
    </footer>
  );
}
