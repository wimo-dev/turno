"use client";

import { useEffect } from "react";
import type { PictureProps } from "../../landing/chapters/section";
import { usePhase } from "../../landing/chapters/stage";
import { browserCopy, CMD, PASSKEY_LABEL, PRINTS, SITE, TOOL } from "../copy";
import { AgentCursor, Field, KeyMark, Lines, PersonPointer, Shot, Window } from "./parts";
import s from "./pictures.module.css";

/*
 * The credential vault. `vault add` keeps a username, a password and a TOTP secret per site in
 * the OS secret store, asked with hidden prompts. An agent then calls `browser_login` with the
 * site's name on its sign-in page: the tool fills the fields, only on the origins the site was
 * stored with, and what the model gets back names the fields and never the values. In a snapshot
 * a password or one-time code field reads `[sensitive field]`, whoever filled it; the username
 * the vault filled reads `[vault: ...]`. The tool then submits the form, unless the identity's
 * `vault submit` says `confirm`. A site can also keep passkeys: `vault passkey add` opens the
 * identity's Chrome on the site's security page and stores the one the person adds there, and
 * `browser_login` with `method: "passkey"` signs in with it through Chrome's virtual
 * authenticator. The result names the passkey by its label and never carries a key. In the
 * picture the person adds it (their pointer, in amber) and the site lists one more passkey, while
 * the keychain gains a row with its label; at sign-in that row lights up as the tool uses it.
 */

/** The phases of each step and how many beats each holds. */
const BEATS: Record<number, number[]> = {
  0: [4, 3, 3, 3, 1],
  1: [4, 3, 3, 3, 1],
  2: [4, 4, 1],
  3: [4, 3, 3, 1],
};

const DOTS = "••••••••";
const CODE = "••••••";

export default function VaultPicture({ lang, chosen, run, drawn, armed, reduced, say }: PictureProps) {
  const words = browserCopy(lang).pictures;
  const t = words.vault;
  const beats = BEATS[chosen] ?? BEATS[0]!;
  const phase = usePhase(`${chosen}-${run}`, beats, run > 0, reduced);
  const p = run > 0 ? phase : 0;

  /* The line under the picture. */
  const passkey = chosen === 3;
  const call = passkey ? `${TOOL.login} { site: "campus", method: "passkey" }` : `${TOOL.login} { site: "campus" }`;
  let prompt = "$";
  let cmd: string = CMD.vaultAddShort;
  let result: string | undefined;
  if (chosen === 0) {
    if (p >= 3) result = t.stored;
  } else if (chosen === 2) {
    cmd = CMD.passkeyAdd;
    if (p >= 2) result = t.passkeyStored;
  } else {
    prompt = "tool";
    cmd = call;
    if (passkey && p >= 2) result = PRINTS.passkeySignedIn;
    if (!passkey && p >= 4) result = PRINTS.submitted;
  }
  useEffect(() => {
    if (run > 0) say({ prompt, cmd, result });
  }, [run, prompt, cmd, result, say]);

  /* What each step draws: the keychain fills on `vault add`; the form fills on `browser_login`. */
  const stored = chosen === 0 ? Math.min(p, 3) : 3;
  const filled = chosen === 1 ? Math.min(p, 3) : 0;
  const keyed = chosen === 3 || (chosen === 2 && p >= 2);
  const added = chosen === 2 && p >= 2;
  const lit = passkey && p >= 1;
  const signedIn = passkey && p >= 2;
  const called = chosen === 1 || passkey;
  const replied = (chosen === 1 && p >= 4) || (passkey && p >= 2);

  return (
    <Shot drawn={drawn} armed={armed}>
      <div className={s.vault}>
        <div className={s.vaultLeft}>
          <div className={s.box}>
            <span className={s.boxLabel}>{t.keychain}</span>
            <div className={s.keychain}>
              {stored === 0 ? (
                <span className={s.quiet}>{t.nothing}</span>
              ) : (
                <span className={s.key}>school / campus</span>
              )}
              <span className={s.entry} data-off={stored < 1 || undefined}>
                <span>{t.username}</span>
                <span>me</span>
              </span>
              <span className={s.entry} data-off={stored < 2 || undefined}>
                <span>{t.password}</span>
                <span className={s.value}>{DOTS}</span>
              </span>
              <span className={s.entry} data-off={stored < 3 || undefined}>
                <span>{t.code}</span>
                <span className={s.value}>{CODE}</span>
              </span>
              <span className={s.entry} data-off={!keyed || undefined}>
                <span>{t.passkey}</span>
                <span className={s.passkeyLabel} data-lit={lit || undefined}>
                  <KeyMark />
                  {PASSKEY_LABEL}
                </span>
              </span>
            </div>
          </div>

          {chosen === 2 ? (
            <Window win="open" url={`${SITE}/account/security`}>
              <div className={`${s.page} ${s.pageForm}`}>
                <span className={s.heading}>{t.security}</span>
                {/* The site lists the new passkey under its own name: the label is the vault's. */}
                <span className={s.siteKey} data-off={!added || undefined}>
                  <KeyMark />
                  <i />
                </span>
                <span className={s.target} data-fit data-ring={p === 1 ? "you" : undefined}>
                  <span className={s.button}>{t.addPasskey}</span>
                  {p === 1 ? <PersonPointer label={words.identities.you} /> : null}
                </span>
              </div>
            </Window>
          ) : (
            <Window win="open" url={signedIn ? SITE : `${SITE}/login`}>
              <div className={`${s.page} ${s.pageForm}`}>
                {signedIn ? (
                  <>
                    <span className={s.signed}>
                      <span aria-hidden>✓</span> {words.identities.signedIn}
                    </span>
                    <Lines />
                  </>
                ) : passkey ? (
                  <span className={s.form}>
                    <span className={s.target} data-fit data-ring={lit ? "agent" : undefined}>
                      <span className={s.button}>
                        <KeyMark />
                        {t.withPasskey}
                      </span>
                      {lit ? <AgentCursor at="on" /> : null}
                    </span>
                  </span>
                ) : (
                  <span className={s.form}>
                    <Field name={t.username} value={filled >= 1 ? "me" : undefined} />
                    <Field name={t.password} value={filled >= 2 ? DOTS : undefined} />
                    <Field name={t.code} value={filled >= 3 ? CODE : undefined} />
                    <span className={s.button}>{t.signIn}</span>
                  </span>
                )}
              </div>
            </Window>
          )}
        </div>

        <div className={`${s.box} ${s.model}`}>
          <span className={s.boxLabel}>{t.model}</span>
          {called ? (
            <>
              <span className={s.call}>
                <span>tool </span>
                {call}
              </span>
              {replied && passkey ? (
                <span className={s.reply}>
                  <Labeled text={PRINTS.passkeySignedIn} />
                </span>
              ) : null}
              {replied && !passkey ? (
                <>
                  <span className={s.reply}>
                    <Vaulted text={PRINTS.filled} />
                  </span>
                  <span className={s.reply}>
                    - textbox "{t.username}": <b>[vault: ...]</b>
                    <br />- textbox "{t.password}": <b>[sensitive field]</b>
                    <br />- textbox "{t.code}": <b>[sensitive field]</b>
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <span className={s.quiet}>{t.notPart}</span>
          )}
        </div>
      </div>
    </Shot>
  );
}

/** A printed line with its `[vault: ...]` mark in turno's blue: the part that stays hidden. */
function Vaulted({ text }: { text: string }) {
  const mark = "[vault: ...]";
  const at = text.indexOf(mark);
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <b>{mark}</b>
      {text.slice(at + mark.length)}
    </>
  );
}

/** The passkey sign-in's printed line with the passkey's label in turno's blue: a name, never a key. */
function Labeled({ text }: { text: string }) {
  const at = text.indexOf(PASSKEY_LABEL);
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <b>{PASSKEY_LABEL}</b>
      {text.slice(at + PASSKEY_LABEL.length)}
    </>
  );
}
