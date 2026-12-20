import Link from "next/link";
import { Orb } from "@/components/brand/orb";
import { Wordmark } from "@/components/brand/wordmark";
import { localePath, type SiteLink } from "@/lib/layout.shared";
import s from "./site-footer.module.css";

/**
 * The footer of every page, from the .foot of the docs, releases and blog boards: the orb and the
 * wordmark, then the two tools, the sections and GitHub.
 */
export function SiteFooter({ lang, links, repo }: { lang: string; links: SiteLink[]; repo: string }) {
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
      {sections.map((link) => (
        <Link key={link.key} href={link.url} prefetch={false}>
          {link.text}
        </Link>
      ))}
      <a href={repo}>GitHub</a>
    </footer>
  );
}
