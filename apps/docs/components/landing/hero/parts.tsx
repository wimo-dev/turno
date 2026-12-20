import Link from "next/link";
import { localePath, REPO } from "@/lib/layout.shared";
import { type Lang, landingCopy } from "../copy";
import { CopyCommand } from "../kit";

/**
 * The pieces of the hero copy. All of them take the language and read the words from copy.ts.
 */

export function HeroEyebrow({ lang, className = "" }: { lang: Lang; className?: string }) {
  return <p className={`t-label ${className}`}>{landingCopy(lang).hero.eyebrow}</p>;
}

/**
 * The page's only h1, one sentence per line: the words of copy.ts, with a line break after the
 * first sentence. Render it exactly once per hero.
 */
export function HeroTitle({ lang, className = "" }: { lang: Lang; className?: string }) {
  const [before, mark, after] = landingCopy(lang).hero.headline;
  const cut = before.indexOf(". ");
  return (
    <h1 id="hero-title" className={`t-h1 ${className}`}>
      {cut < 0 ? (
        before
      ) : (
        <>
          {before.slice(0, cut + 1)}
          <br />
          {before.slice(cut + 2)}
        </>
      )}
      <em className="t-mark">{mark}</em>
      {after}
    </h1>
  );
}

export function HeroHook({ lang, className = "" }: { lang: Lang; className?: string }) {
  return <p className={`m-0 font-serif text-[clamp(24px,2.4vw,32px)] leading-tight ${className}`}>{landingCopy(lang).hero.hook}</p>;
}

export function HeroLead({ lang, className = "" }: { lang: Lang; className?: string }) {
  return <p className={`t-lead ${className}`}>{landingCopy(lang).hero.lead}</p>;
}

export function HeroDemo({ lang, className = "" }: { lang: Lang; className?: string }) {
  const t = landingCopy(lang);
  return (
    <div className={`flex flex-col items-start gap-3 ${className}`}>
      <p className="t-label">{t.hero.demoLabel}</p>
      <CopyCommand run="npx turno-cli demo" copyLabel={t.rail.copy} copiedLabel={t.rail.copied} />
      <p className="m-0 text-sm text-fd-muted-foreground">{t.hero.demoNote}</p>
    </div>
  );
}

export function HeroActions({ lang, className = "" }: { lang: Lang; className?: string }) {
  const t = landingCopy(lang);
  return (
    <div className={`flex flex-wrap gap-3 ${className}`}>
      <Link href={localePath(lang, "/docs")} className="t-btn">
        {t.hero.docs} <span aria-hidden>→</span>
      </Link>
      <a href={REPO} rel="noreferrer noopener" className="t-btn">
        GitHub
      </a>
    </div>
  );
}
