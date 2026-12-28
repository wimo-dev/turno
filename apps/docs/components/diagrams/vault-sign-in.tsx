import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * A vault sign-in in three columns (docs/browser/vault): the OS secret store, the sign-in page
 * the tool fills (a browser window), and what the agent gets back (a dark block, as code). Every
 * word comes from that page. The masked values are hidden from assistive technology: the
 * description says they stay secret.
 */
const FIELDS: [string, string, boolean][] = [
  ["username", "alice", false],
  ["password", "••••••••", true],
  ["one-time code", "••••••", true],
];

export function VaultSignIn() {
  return (
    <DiagramFrame
      title="A vault sign-in"
      description="A vault sign-in: the username, password and TOTP secret stay in the OS secret store; browser_login fills them into the sign-in page; the agent's page snapshot shows the password and the one-time code as [sensitive field], and the result says it submitted without the values"
    >
      <div className={s.vault}>
        <div className={`${s.bx} ${s.store}`}>
          <span className={s.t}>OS secret store</span>
          <span className={s.n}>macOS Keychain · Linux Secret Service · DPAPI-encrypted files on Windows</span>
          <div className={s.kv}>
            <span>username</span>
            <span>alice</span>
          </div>
          <div className={s.kv}>
            <span>password</span>
            <span aria-hidden="true">••••••••</span>
          </div>
          <div className={s.kv}>
            <span>TOTP secret</span>
            <span aria-hidden="true">••••••••</span>
          </div>
        </div>

        <div className={s.ar}>fills</div>

        <div className="tb-win">
          <div className="tb-wbar">
            <span className={s.dots} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className={`tb-url ${s.url}`}>https://mail.example.com/login</span>
          </div>
          <div className={s.page}>
            <span className={s.pageTitle}>{openHyphens("sign-in page")}</span>
            {FIELDS.map(([name, value, masked]) => (
              <div key={name} className={s.field}>
                {name}
                <span className={s.input} aria-hidden={masked ? "true" : undefined}>
                  {value}
                </span>
              </div>
            ))}
            <span className={s.n}>Enter in the last field it filled</span>
          </div>
        </div>

        <div className={s.ar}>snapshot</div>

        <div className={`tb-cb ${s.agent}`}>
          <div className="tb-cbh">
            <span className="tb-cbd" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>the agent</span>
          </div>
          <div className={s.agentBody}>
            <span>
              browser_login <span className={s.v}>mail</span>
            </span>
            <span className={`${s.c} ${s.gap}`}>password</span>
            <span>[sensitive field]</span>
            <span className={`${s.c} ${s.gap}`}>one-time code</span>
            <span>[sensitive field]</span>
            <span className={`${s.c} ${s.end}`}>the result says so without the values</span>
          </div>
        </div>
      </div>
    </DiagramFrame>
  );
}
