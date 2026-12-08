import Link from "next/link";
import { CopyCommand } from "../landing/kit";
import { localePath } from "@/lib/layout.shared";
import { type BrowserCopy, type Feature, SHOTS, type ShotId } from "./copy";
import { Glyph } from "./pictures/glyphs";
import s from "./page.module.css";

interface Labels {
  copyLabel: string;
  copiedLabel: string;
}

/** Text with `code` between backticks set in mono. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, index) =>
        // Parts of one fixed sentence: their order never changes.
        index % 2 === 1 ? <code key={index}>{part}</code> : part,
      )}
    </>
  );
}

function Run({ run, labels }: { run: string; labels: Labels }) {
  // A tool is something an agent calls, not a line to copy into a shell.
  if (!run.includes(" ")) {
    return (
      <p className={s.tool}>
        <span>tool</span> {run}
      </p>
    );
  }
  return <CopyCommand run={run} {...labels} />;
}

function Body({ feature, lang, labels }: { feature: Feature; lang: string; labels: Labels }) {
  return (
    <>
      <p className={s.cardText}>
        <Inline text={feature.text} />
      </p>
      <div className={s.cardFoot}>
        {feature.run ? <Run run={feature.run} labels={labels} /> : null}
        <Link href={localePath(lang, feature.more.href)} className={s.link}>
          {feature.more.text} <span aria-hidden>→</span>
        </Link>
      </div>
    </>
  );
}

/** Four measured numbers: the one before in dim ink, the one after in turno's blue, what was compared, when, and the method. */
export function Measured({ t, lang }: { t: BrowserCopy; lang: string }) {
  return (
    <ul className={s.measures}>
      {t.measured.items.map((item) => (
        <li key={item.what} className={s.measure}>
          <p className={s.measureFigure}>
            <span className={s.before}>{item.before}</span>
            <span aria-hidden className={s.arrow}>
              →
            </span>
            <span className={s.after}>{item.after}</span>
            <span className={s.unit}>{item.unit}</span>
          </p>
          <p className={s.measureWhat}>{item.what}</p>
          <p className={s.measureFoot}>
            <span>{item.when}</span>
            <Link href={localePath(lang, item.more.href)} className={s.link}>
              {item.more.text} <span aria-hidden>→</span>
            </Link>
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * One screenshot, and its dark version when there is one: CSS shows the one of the site's theme,
 * and a lazy image that is not shown is never fetched.
 */
function Shot({ id, t }: { id: ShotId; t: BrowserCopy }) {
  const file = SHOTS[id];
  const words = t.watch.shots[id];
  return (
    <figure className={s.shot} data-id={id}>
      <div className={s.shotFrame}>
        <img
          src={file.src}
          alt={words.alt}
          width={file.width}
          height={file.height}
          loading="lazy"
          decoding="async"
          className={file.dark ? s.shotLight : undefined}
        />
        {file.dark ? (
          <img
            src={file.dark}
            alt={words.altDark ?? words.alt}
            width={file.width}
            height={file.height}
            loading="lazy"
            decoding="async"
            className={s.shotDark}
          />
        ) : null}
      </div>
      <figcaption className={s.shotCaption}>{words.caption}</figcaption>
    </figure>
  );
}

/** The real product: the live view across the band, then the side panel and teach mode's review beside the links. */
export function Watch({ t, lang }: { t: BrowserCopy; lang: string }) {
  return (
    <div className={s.watch}>
      <Shot id="live" t={t} />
      <Shot id="side" t={t} />
      <Shot id="teach" t={t} />
      <ul className={s.watchMore}>
        {t.watch.more.map((more) => (
          <li key={more.href + more.text}>
            <Link href={localePath(lang, more.href)} className={s.link}>
              {more.text} <span aria-hidden>→</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Everything in the box: one catalog, grouped by what you get, a picture and a way in on every card. */
export function Box({ t, lang, labels }: { t: BrowserCopy; lang: string; labels: Labels }) {
  return (
    <div className={s.groups}>
      {t.box.groups.map((group) => (
        <section key={group.id} className={s.group} aria-labelledby={`box-${group.id}`}>
          <h3 id={`box-${group.id}`} className={`t-label ${s.groupLabel}`}>
            {group.label}
          </h3>
          <div className={s.cards}>
            {group.items.map((feature) => (
              <article key={feature.id} className={s.card} data-id={feature.id}>
                <Glyph feature={feature} />
                <div className={s.cardBody}>
                  <h4 className={s.cardTitle}>{feature.title}</h4>
                  <Body feature={feature} lang={lang} labels={labels} />
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
