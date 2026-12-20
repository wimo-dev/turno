import { cliSiteHome, localePath } from "@/lib/layout.shared";
import s from "./closing.module.css";
import type { ClosingCopy, HeroCopy } from "./copy";
import { CopyCommand } from "./copy-command";

/*
 * The closing call (the install command to copy, the docs, turno), the note on acceptable use,
 * and the line that says turno browser is part of turno, beside a parked tab. Both turno links go
 * to turno's own site. The site footer follows; this is not a second footer.
 */

export function Closing({ copy: t, install, docs, lang }: { copy: ClosingCopy; install: HeroCopy["install"]; docs: string; lang: string }) {
  return (
    <>
      <section id="start" aria-labelledby="start-title" className={s.section}>
        <h2 id="start-title" className={s.title} data-reveal="hd">
          {t.title.before}
          <em>{t.title.em}</em>
        </h2>
        <div className={s.actions}>
          <CopyCommand command={install.command} copy={install.copy} copied={install.copied} failed={install.failed} label={install.label} />
          <a href={localePath(lang, "/docs/browser")} className={s.button}>
            {docs}
          </a>
          <a href={cliSiteHome(lang)} className={s.button}>
            {t.turno}
          </a>
        </div>
        <p id="use" className={s.legal}>
          {t.legal.before}
          <a href={localePath(lang, t.legalPath)}>{t.legal.link}</a>
          {t.legal.after}
        </p>
      </section>
      <div className={s.parked}>
        <span aria-hidden="true" className={s.tab}>
          <span className={s.tabBar} />
          <span className={s.tabWord}>{t.parked.drawing}</span>
        </span>
        <p className={s.parkedText}>
          {t.parked.text.before}
          <a href={cliSiteHome(lang)}>{t.parked.text.link}</a>
          {t.parked.text.after}
        </p>
      </div>
    </>
  );
}
