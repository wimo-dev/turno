import type { PitchCopy } from "./copy";
import s from "./pitch.module.css";

/*
 * The three statements after the hero, each over a small drawing (a browser asking to sign in, a
 * browser in a cloud billed by the hour, a browser signed in on your machine), then what turno
 * browser is and four facts. Each statement is brightest at the middle of the window
 * (data-scrub="beat", landing-motion.ts).
 */

const DRAWINGS = [SignedOut, Rented, Yours];

export function Pitch({ copy: t }: { copy: PitchCopy }) {
  return (
    <section aria-labelledby="pitch" className={s.pitch}>
      <h2 id="pitch" className={s.statements}>
        {t.statements.map((statement, i) => {
          const Drawing = DRAWINGS[i] ?? SignedOut;
          return (
            <span key={statement.line.em} className={s.beat} data-scrub="beat">
              <Drawing label={statement.drawing} />
              {statement.accent ? (
                <em className={s.line}>
                  {statement.line.before}
                  {statement.line.em}
                </em>
              ) : (
                <span className={s.line}>
                  {statement.line.before}
                  <span className={s.muted}>{statement.line.em}</span>
                </span>
              )}
            </span>
          );
        })}
      </h2>
      <div className={s.beat} data-scrub="beat">
        <p className={s.paragraph}>{t.paragraph}</p>
        <ul className={s.facts}>
          {t.facts.map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function SignedOut({ label }: { label: string }) {
  return (
    <span aria-hidden="true" className={s.signedOut}>
      <span className={s.signedOutBar} />
      <span className={s.signedOutText}>{label}</span>
    </span>
  );
}

function Rented({ label }: { label: string }) {
  return (
    <span aria-hidden="true" className={s.cloud}>
      <span className={s.cloudWin}>
        <span className={s.cloudBar} />
      </span>
      <span className={s.bill}>{label}</span>
    </span>
  );
}

function Yours({ label }: { label: string }) {
  return (
    <span aria-hidden="true" className={s.yours}>
      <span className={s.yoursBar}>
        <i className={s.yoursDot} />
        <i className={s.yoursUrl} />
      </span>
      <span className={s.yoursBody}>
        <span className={s.yoursPill}>
          <i />
          {label}
        </span>
      </span>
    </span>
  );
}
