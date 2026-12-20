import type { HeroCopy } from "./copy";
import type { Identity, MomentId } from "./data";
import { fill } from "./fill";
import s from "./scenes.module.css";

/*
 * The page inside the hero's window for each moment: a repository opened signed in, a sign-in
 * filled from the vault, a payment left to you, the tabs of a session and a replayed flow. Only
 * the drawing; the window around it and the reading for screen readers are in hero.tsx.
 */

type Scenes = HeroCopy["scenes"];

export function Scene({ moment, scenes, identity }: { moment: MomentId; scenes: Scenes; identity: Identity }) {
  switch (moment) {
    case "signed":
      return <Signed t={scenes.signed} />;
    case "vault":
      return <Vault t={scenes.vault} identity={identity} />;
    case "click":
      return <Click t={scenes.click} />;
    case "tabs":
      return <Tabs t={scenes.tabs} />;
    case "replay":
      return <Replay t={scenes.replay} />;
  }
}

function Signed({ t }: { t: Scenes["signed"] }) {
  return (
    <div className={s.col16}>
      <div className={s.repoHead}>
        <span className={s.repo}>
          {t.owner} <span className={s.muted}>/</span> {t.repo}
        </span>
        <span className={s.public}>{t.visibility}</span>
        <span className={s.grow} />
        <span className={s.signed}>
          <i className={s.dot22} />
          {t.status}
        </span>
      </div>
      <div className={s.repoNav}>
        {t.nav.map((item, i) => (
          <span key={item} className={i === 0 ? s.repoNavOn : undefined}>
            {item}
          </span>
        ))}
      </div>
      <div className={s.files}>
        {t.files.map(([name, about]) => (
          <div key={name} className={s.file}>
            <span className={s.fileName}>{name}</span>
            <span className={s.muted}>{about}</span>
          </div>
        ))}
      </div>
      <p className={s.note}>{t.note}</p>
    </div>
  );
}

function Vault({ t, identity }: { t: Scenes["vault"]; identity: Identity }) {
  return (
    <div className={s.vault}>
      <div className={s.form}>
        <span className={s.formTitle}>{t.title}</span>
        <span className={`${s.field} ${s.fieldUser}`}>{fill(t.user, { identity })}</span>
        <span className={`${s.field} ${s.fieldOn}`}>
          <span className={s.dots}>
            ••••••••••<span className={`tb-caret ${s.caret}`}>|</span>
          </span>
          <span className={s.tagA}>{t.fromVault}</span>
        </span>
        <span className={s.field}>
          <span className={s.dots}>••• •••</span>
          <span className={s.tagM}>{t.oneTime}</span>
        </span>
        <span className={s.submit}>{t.submit}</span>
      </div>
      <div className={s.model}>
        <span className={s.modelLabel}>{t.modelLabel}</span>
        <span>
          {fill(t.model.before, { identity })}
          <span className={s.modelMark}>{t.model.em}</span>
          {t.model.after}
        </span>
      </div>
    </div>
  );
}

function Click({ t }: { t: Scenes["click"] }) {
  return (
    <div className={s.col14}>
      <div className={s.warning}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <circle cx="8" cy="8" r="6.3" />
          <path d="M8 4.6v3.9M8 11.2v.2" />
        </svg>
        {t.warning}
      </div>
      <span className={s.formTitle}>{t.title}</span>
      <div className={s.bill}>
        {t.lines.map(([what, amount]) => (
          <div key={what} className={s.billLine}>
            <span>{what}</span>
            <span className={s.mono}>{amount}</span>
          </div>
        ))}
        <div className={s.billTotal}>
          <span>{t.total[0]}</span>
          <span className={s.mono}>{t.total[1]}</span>
        </div>
      </div>
      <div className={s.payRow}>
        <span className={s.pay}>{t.pay}</span>
        <span className={s.payNote}>{t.note}</span>
      </div>
    </div>
  );
}

function Tabs({ t }: { t: Scenes["tabs"] }) {
  return (
    <div className={s.col14}>
      <div className={s.pages}>
        {t.pages.map((page) => (
          <span key={page.host} className={s.page} data-kind={page.kind}>
            <span>{page.host}</span>
            <span className={s.pageState}>{page.state}</span>
          </span>
        ))}
      </div>
      <p className={s.note}>{t.note}</p>
    </div>
  );
}

function Replay({ t }: { t: Scenes["replay"] }) {
  return (
    <div className={s.col12}>
      <div className={s.flowHead}>
        <span className={s.formTitle}>{t.name}</span>
        <span className={s.flowSub}>{t.sub}</span>
      </div>
      <div className={s.flow}>
        {t.steps.map((step) => (
          <div key={step.text} className={s.flowStep}>
            <span className={s.ok}>✓</span>
            <span className={s.grow}>{step.text}</span>
            <span className={step.param ? s.param : s.same}>{step.tag}</span>
          </div>
        ))}
      </div>
      <p className={s.note}>{t.note}</p>
    </div>
  );
}
