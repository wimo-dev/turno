import "./landing.css";
import { asLang, landingCopy } from "./copy";
import ThreadsHero from "./hero/threads";
import { Chapters } from "./chapters/chapters";
import { ChapterList, Thread } from "./chapters/thread";

/**
 * The landing page: the hero, then the story under it (where to start, the nine chapters) with
 * the conversation's thread down its left gutter, and the page's foot where the thread ends.
 * The whole page sits over the drifting light of the identity, as the browser landing does.
 */
export function LandingPage({ lang: given }: { lang: string }) {
  const lang = asLang(given);
  const t = landingCopy(lang);

  return (
    <main className="t-site flex-1">
      <div aria-hidden="true" className="tb-veil t-veil" />
      <div aria-hidden="true" className="t-veil2" />
      <div aria-hidden="true" className="t-veil3" />

      <section id="hero" className="t-hero" aria-labelledby="hero-title">
        <ThreadsHero lang={lang} />
      </section>

      <div className="t-story">
        <Thread />

        {/* The handover: the thread comes in here, under the hero, and the reader picks a way in. */}
        <div className="t-wrap t-start">
          <p className="t-label">{t.pains.title}</p>
          <nav className="t-pains tb-stg" aria-label={t.pains.title}>
            {t.pains.items.map((pain) => (
              <a key={pain.to} href={`#${pain.to}`} className="t-pain">
                <span>{pain.text}</span>
                <span aria-hidden className="t-pain-go">
                  ↓
                </span>
              </a>
            ))}
          </nav>
          <ChapterList lang={lang} where="start" />
        </div>

        <Chapters lang={lang} />
      </div>

      <footer className="t-section">
        <div className="t-wrap t-foot">
          <ChapterList lang={lang} where="end" />
          <div className="t-foot-row">
            <p>{t.footer.disclaimer}</p>
            <p className="t-foot-by">
              {t.footer.madeBy} <a href="https://wimo.dev">{t.footer.site}</a>
            </p>
          </div>
        </div>
      </footer>
    </main>
  );
}
