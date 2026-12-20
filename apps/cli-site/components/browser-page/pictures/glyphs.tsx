import type { ReactNode } from "react";
import type { BoxId, BoxItem } from "../copy";
import g from "./glyphs.module.css";

/*
 * One small picture per card of the catalog: hairlines and squares, the identity in its tone,
 * turno and the agent in blue. A picture shows the idea in one glance; the card's text says the rest.
 * A new card whose own picture is not drawn yet can show Pending, a plain hairline square.
 */

/** The picture of a card of the catalog. `words` are the few it shows, in the page's language. */
export function Glyph({ feature }: { feature: BoxItem }) {
  const Picture = GLYPHS[feature.id];
  return (
    <div aria-hidden className={g.glyph} data-id={feature.id}>
      <Picture words={feature.words ?? []} />
    </div>
  );
}

type GlyphProps = { words: string[] };

/** The agent's tab as a picture next to the timeline of its steps, with the controls of the view under them. */
function Live({ words }: GlyphProps) {
  return (
    <div className={g.live}>
      <div className={g.panel}>
        <div className={g.screen}>
          <i />
          <i />
          <i />
          <span className={g.cursorAgent} />
          <span className={g.cursorYou} />
        </div>
        <div className={g.steps}>
          <i />
          <i />
          <i />
          <i data-now />
        </div>
      </div>
      <div className={g.controls}>
        <span className={g.follow}>
          <b /> {words[0]}
        </span>
        <span className={g.key} data-on>
          {words[1]}
        </span>
        <span className={g.key}>{words[2]}</span>
      </div>
    </div>
  );
}

/** Where each line of the whole tree ends, and each line of the compact one (all different). */
const TREE_ENDS = [90, 80, 94, 70, 86, 92, 76, 88, 82];
const COMPACT_ENDS = [208, 196, 212];

/** A page's whole tree, and the shorter one the model gets, its refs in blue. */
function Snapshot() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="8" width="84" height="80" className={g.line} />
      {TREE_ENDS.map((end, index) => (
        <path key={end} d={`M${26 + (index % 3) * 6} ${16 + index * 8} H${end}`} className={g.line} />
      ))}
      <path d="M112 48 H128 M122 42 L128 48 L122 54" className={g.blue} />
      <rect x="138" y="24" width="84" height="48" className={g.ink} />
      {COMPACT_ENDS.map((end, index) => (
        <g key={end}>
          <rect x="146" y={32 + index * 12} width="4" height="4" className={g.blueFill} />
          <path d={`M156 ${34 + index * 12} H${end}`} className={g.ink} />
        </g>
      ))}
    </svg>
  );
}

/** Cookies as the agent reads them: what is harmless stays, what keeps you signed in is masked. */
function Storage() {
  return (
    <div className={g.storage}>
      <span>
        theme <b>dark</b>
      </span>
      <span data-masked>
        session <b>[masked]</b>
      </span>
      <span data-masked>
        csrf_token <b>[masked]</b>
      </span>
    </div>
  );
}

/** One strip of tabs, each held by one of three sessions. */
function Sharing({ words }: GlyphProps) {
  const holders = ["a", "a", "b", "c", "c", "b"];
  return (
    <div className={g.sharing}>
      <div className={g.tabs}>
        {holders.map((holder, index) => (
          // A fixed row of tabs: their order never changes.
          <span key={index} className={g.tab} data-holder={holder} />
        ))}
      </div>
      <div className={g.legend}>
        {["a", "b", "c"].map((holder) => (
          <span key={holder} data-holder={holder}>
            <b /> {words[0]} {holder}
          </span>
        ))}
      </div>
    </div>
  );
}

/** The sites an identity may show, and one it may not. */
function Policy() {
  return (
    <div className={g.policy}>
      <span data-ok>
        <b>✓</b> example.com
      </span>
      <span data-ok>
        <b>✓</b> *.example.com
      </span>
      <span>
        <b>✕</b> elsewhere.test
      </span>
    </div>
  );
}

/** An instruction in plain words, and the calls it turns into. */
function Act({ words }: GlyphProps) {
  return (
    <div className={g.act}>
      <span className={g.said}>“{words[0]}”</span>
      <span className={g.call}>
        <i>→</i> browser_click
      </span>
      <span className={g.call}>
        <i>→</i> browser_click
      </span>
    </div>
  );
}

/** A captcha widget, and the token that comes back from the solver service. */
function Captcha({ words }: GlyphProps) {
  return (
    <div className={g.captcha}>
      <span className={g.widget}>
        <b>✓</b>
        <i />
      </span>
      <span className={g.wire}>
        <i>{words[1]}</i>
      </span>
      <span className={g.solver}>{words[0]}</span>
    </div>
  );
}

/** Two ways to a target: one straight jump, and the curve a hand would draw. */
function Humanize() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <path d="M22 76 L196 28" className={g.dashed} />
      <path d="M22 76 C 70 86, 130 14, 198 30" className={g.ink} />
      <rect x="186" y="18" width="32" height="22" className={g.target} />
      <rect x="19" y="73" width="6" height="6" className={g.fill} />
      {[58, 96, 134, 166].map((x, index) => (
        <rect key={x} x={x} y={[70, 52, 36, 30][index]} width="3" height="3" className={g.fill} />
      ))}
    </svg>
  );
}

/** A page as a person sees it, and the same page as text only. */
function Read() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="14" width="84" height="68" className={g.line} />
      <rect x="26" y="22" width="68" height="26" className={g.faint} />
      <path d="M26 58 H86 M26 66 H74 M26 74 H80" className={g.line} />
      <path d="M112 48 H128 M122 42 L128 48 L122 54" className={g.blue} />
      <rect x="138" y="14" width="84" height="68" className={g.ink} />
      <path d="M146 26 H206 M146 36 H194 M146 46 H210 M146 56 H186 M146 66 H202" className={g.ink} />
    </svg>
  );
}

/** Your own Chrome, already open, and the agent that connects to it. */
function Attach() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="64" y="12" width="158" height="72" className={g.ink} />
      <path d="M64 30 H222" className={g.ink} />
      <rect x="72" y="18" width="34" height="12" className={g.ink} />
      <rect x="110" y="18" width="34" height="12" className={g.line} />
      <rect x="148" y="18" width="34" height="12" className={g.line} />
      <path d="M76 44 H150 M76 54 H132 M76 64 H142" className={g.line} />
      <rect x="14" y="40" width="16" height="16" className={g.blueFill} />
      <path d="M30 48 H64" className={g.blue} />
      <rect x="60" y="44" width="8" height="8" className={g.blueFill} />
    </svg>
  );
}

/** Another browser, on a profile of its own. */
function Camoufox() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="20" width="92" height="60" className={g.line} />
      <path d="M18 34 H110" className={g.line} />
      <path d="M26 46 H92 M26 56 H78" className={g.line} />
      <path d="M118 50 H130" className={g.dashed} />
      <rect x="138" y="12" width="88" height="72" className={g.tone} />
      <path d="M138 28 H226" className={g.tone} />
      <circle cx="148" cy="20" r="3" className={g.toneFill} />
      <path d="M146 42 H212 M146 52 H196 M146 62 H206" className={g.ink} />
    </svg>
  );
}

/** A session as a timeline: a frame after each action, and a play head. */
function Record() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      {[20, 62, 104, 146, 188].map((x, index) => (
        <g key={x}>
          <rect x={x} y="14" width="32" height="24" className={index === 2 ? g.ink : g.line} />
          <path d={`M${x + 16} 38 V58`} className={g.line} />
        </g>
      ))}
      <path d="M12 62 H228" className={g.ink} />
      <path d="M120 54 V78" className={g.blue} />
      <rect x="116" y="76" width="8" height="8" className={g.blueFill} />
      {[36, 78, 162, 204].map((x) => (
        <rect key={x} x={x - 2} y="60" width="4" height="4" className={g.fill} />
      ))}
    </svg>
  );
}

/** The way out to a site, through a proxy of yours. */
function Network() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="16" y="34" width="40" height="28" className={g.tone} />
      <path d="M56 48 H98" className={g.ink} />
      <rect x="98" y="30" width="44" height="36" className={g.dashedBox} />
      <path d="M108 48 H132 M126 42 L132 48 L126 54" className={g.blue} />
      <path d="M142 48 H184" className={g.ink} />
      <rect x="184" y="30" width="40" height="36" className={g.ink} />
      <path d="M192 42 H216 M192 52 H208" className={g.line} />
    </svg>
  );
}

/** A page's requests: some never leave, and what is kept stays on disk. */
function Lighter() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      {[16, 30, 44, 58, 72].map((y, index) => {
        const blocked = index === 1 || index === 3;
        return (
          <g key={y}>
            <rect x="18" y={y} width={[120, 96, 132, 84, 110][index]} height="8" className={blocked ? g.faint : g.fill} />
            {blocked ? <path d={`M14 ${y + 4} H${[96, 84][index === 1 ? 0 : 1] + 26}`} className={g.strike} /> : null}
          </g>
        );
      })}
      <rect x="176" y="26" width="46" height="46" className={g.ink} />
      <path d="M186 26 V44 H212 V26 M186 58 H212" className={g.ink} />
    </svg>
  );
}

/** An element on a page, ringed while the agent acts on it, with the ripple of its click. */
function Cursor() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="10" width="204" height="76" className={g.line} />
      <path d="M30 26 H132 M30 36 H108" className={g.line} />
      <rect x="30" y="54" width="72" height="20" className={g.ink} />
      <rect x="25" y="49" width="82" height="30" className={g.blue} />
      <rect x="124" y="54" width="86" height="20" className={g.line} />
      <circle cx="84" cy="64" r="4" className={g.blue} />
      <circle cx="84" cy="64" r="10" className={g.blueDashed} />
    </svg>
  );
}

/** The screen of your machine: the agent's window waits on you, and a notification says so. */
function Notify() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="8" width="204" height="80" className={g.line} />
      <rect x="30" y="34" width="96" height="44" className={g.line} />
      <rect x="30" y="34" width="96" height="5" className={g.toneFill} />
      <path d="M40 50 H108 M40 60 H90" className={g.line} />
      <rect x="136" y="16" width="78" height="30" className={g.ink} />
      <rect x="144" y="24" width="6" height="6" className={g.toneFill} />
      <path d="M158 27 H204" className={g.ink} />
      <path d="M144 38 H190" className={g.line} />
    </svg>
  );
}

/** A Spanish identity's page: the banner of a person step, its button in Spanish. */
function Spanish() {
  return (
    <div className={g.spanish}>
      <span className={g.locale}>es-MX</span>
      <span className={g.mini}>
        <span className={g.banner}>
          <i />
          <b>Listo</b>
        </span>
        <span className={g.rows}>
          <i />
          <i />
        </span>
      </span>
    </div>
  );
}

/** Where each action of the batch ends (all different). */
const BATCH_ENDS = [78, 66, 84, 60, 74, 70];

/** Several actions, each with its check, held in one call. */
function Batch() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      {BATCH_ENDS.map((end, index) => (
        <g key={end}>
          <rect x="18" y={13 + index * 13} width="6" height="6" className={g.line} />
          <path d={`M32 ${16 + index * 13} H${end}`} className={g.ink} />
        </g>
      ))}
      <path d="M98 10 H106 V86 H98" className={g.blue} />
      <path d="M116 48 H136 M130 42 L136 48 L130 54" className={g.blue} />
      <rect x="146" y="34" width="76" height="28" className={g.ink} />
      <rect x="155" y="45" width="6" height="6" className={g.blueFill} />
      <path d="M168 48 H210" className={g.ink} />
    </svg>
  );
}

/** The wait after an action: it ends at the page's two quiet frames, well before its cap. */
function Wait() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="52" width="178" height="10" className={g.faint} />
      <rect x="18" y="30" width="96" height="10" className={g.fill} />
      {[120, 132].map((x) => (
        <rect key={x} x={x} y="30" width="8" height="10" className={g.blueFill} />
      ))}
      <path d="M196 14 V82" className={g.dashed} />
      <path d="M18 76 H222" className={g.line} />
    </svg>
  );
}

/** A session that checks out, then breaks, and asks you to sign in again. */
function Health() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <path d="M18 54 H108" className={g.ink} />
      <rect x="44" y="26" width="16" height="16" className={g.blue} />
      <path d="M48 34 L51 37 L57 31" className={g.blue} />
      <path d="M52 42 V54" className={g.line} />
      <path d="M120 44 L114 64 M130 44 L124 64" className={g.ink} />
      <path d="M136 54 H186" className={g.dashed} />
      <rect x="190" y="42" width="32" height="24" className={g.tone} />
      <path d="M198 54 H214" className={g.tone} />
    </svg>
  );
}

/** Each request, where it arrives on the timeline, and the evenly spaced slot it is held to. */
const PACE_HOLDS = [
  [28, 44],
  [38, 88],
  [48, 132],
  [58, 176],
] as const;

/** Requests that come in a burst, each held to its own slot on an evenly spaced timeline. */
function Pace() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <path d="M18 76 H222" className={g.ink} />
      {[44, 88, 132, 176, 220].map((x) => (
        <path key={x} d={`M${x} 70 V82`} className={g.line} />
      ))}
      {PACE_HOLDS.map(([from, slot]) => (
        <g key={from}>
          <rect x={from - 3} y="12" width="6" height="6" className={g.fill} />
          <path d={`M${from} 18 L${slot} 54`} className={g.dashed} />
          <rect x={slot - 3} y="54" width="6" height="6" className={g.blueFill} />
        </g>
      ))}
    </svg>
  );
}

/** The session's own requests as a list, and one folder with the page saved three ways. */
function Capture() {
  return (
    <div className={g.capture}>
      <div className={g.requests}>
        <span>
          <b>GET</b> /courses <i>200</i>
        </span>
        <span>
          <b>POST</b> /search <i>200</i>
        </span>
        <span>
          <b>GET</b> /api/me <i>200</i>
        </span>
      </div>
      <div className={g.folder}>
        <span>png</span>
        <span>html</span>
        <span>pdf</span>
      </div>
    </div>
  );
}

/** Your machine: one way out, to the site a credential belongs to; another that goes nowhere. */
function Leaves() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="12" width="92" height="62" className={g.ink} />
      <path d="M10 80 H118" className={g.ink} />
      <path d="M30 26 H86 M30 36 H72" className={g.line} />
      <rect x="30" y="52" width="10" height="10" className={g.toneFill} />
      <path d="M110 30 H182 M176 24 L182 30 L176 36" className={g.blue} />
      <rect x="190" y="18" width="32" height="24" className={g.ink} />
      <path d="M110 57 H154" className={g.dashed} />
      <path d="M162 50 L176 64 M176 50 L162 64" className={g.ink} />
    </svg>
  );
}

/** Three browsers to pick from; the identity opens in one. */
function Browsers() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      {[18, 92, 166].map((x, index) => (
        <g key={x}>
          <rect x={x} y="22" width="56" height="52" className={index === 0 ? g.ink : g.line} />
          <path d={`M${x} 34 H${x + 56}`} className={index === 0 ? g.ink : g.line} />
          <rect x={x + 6} y="26" width="4" height="4" className={index === 0 ? g.toneFill : g.faint} />
          <path d={`M${x + 8} 46 H${x + 44} M${x + 8} 56 H${x + 34}`} className={g.line} />
        </g>
      ))}
    </svg>
  );
}

/** A session in one locked file, carried from one machine to another. */
function Export() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="14" y="24" width="52" height="38" className={g.ink} />
      <path d="M8 68 H72" className={g.ink} />
      <rect x="174" y="24" width="52" height="38" className={g.ink} />
      <path d="M168 68 H232" className={g.ink} />
      <path d="M72 44 H98 M142 44 H166" className={g.dashed} />
      <path d="M160 38 L166 44 L160 50" className={g.ink} />
      <path d="M104 24 H126 L136 34 V66 H104 Z M126 24 V34 H136" className={g.ink} />
      <path d="M115 48 V43 A5 5 0 0 1 125 43 V48" className={g.blue} />
      <rect x="112" y="48" width="16" height="11" className={g.blueFill} />
    </svg>
  );
}

/** A passkey leaves the vault as a file for a password manager. */
function Passkeys() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="21" y="20" width="64" height="52" className={g.ink} />
      <circle cx="41" cy="46" r="7" className={g.ink} />
      <path d="M48 46 H71 M63 46 V53 M69 46 V51" className={g.ink} />
      <path d="M91 46 H155" className={g.dashed} />
      <path d="M149 40 L155 46 L149 52" className={g.ink} />
      <path d="M169 20 H207 L219 32 V72 H169 Z M207 20 V32 H219" className={g.ink} />
      <circle cx="185" cy="52" r="6" className={g.blue} />
      <path d="M191 52 H209 M202 52 V58 M207 52 V56" className={g.blue} />
    </svg>
  );
}

/** One tool call from a terminal, and the page's tree it prints. */
function Shell() {
  return (
    <div className={g.shell}>
      <span>
        <i>$</i> turno-browser do
      </span>
      <span className={g.out}>
        <b />
        <i />
      </span>
      <span className={g.out}>
        <b />
        <i />
      </span>
      <span className={g.out}>
        <b />
        <i />
      </span>
    </div>
  );
}

/** Where each checked line ends (all different). */
const CHECK_ENDS = [170, 150, 186];

/** A list of checks, each ticked; the last one is an identity. */
function Checks() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      {CHECK_ENDS.map((end, index) => {
        const y = 14 + index * 26;
        return (
          <g key={end}>
            <rect x="52" y={y} width="14" height="14" className={g.ink} />
            <path d={`M55 ${y + 7} L58 ${y + 10} L63 ${y + 4}`} className={g.blue} />
            {index === 2 ? <rect x="78" y={y + 4} width="6" height="6" className={g.toneFill} /> : null}
            <path d={`M${index === 2 ? 92 : 78} ${y + 7} H${end}`} className={g.ink} />
          </g>
        );
      })}
    </svg>
  );
}

/** An identity's folder, then only its dashed outline, checked empty. */
function Remove() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <path d="M22 26 H48 L54 32 H94 V74 H22 Z" className={g.ink} />
      <path d="M32 46 H80 M32 56 H66" className={g.line} />
      <path d="M106 50 H126 M120 44 L126 50 L120 56" className={g.blue} />
      <path d="M138 26 H164 L170 32 H210 V74 H138 Z" className={g.dashed} />
      <path d="M214 20 L219 25 L228 14" className={g.blue} />
    </svg>
  );
}

/** The yes comes from your own terminal; the click it unlocks is then the agent's. */
function Consent() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="26" width="72" height="44" className={g.ink} />
      <path d="M18 36 H90" className={g.line} />
      <rect x="24" y="29" width="4" height="4" className={g.toneFill} />
      <path d="M28 46 L34 51 L28 56" className={g.ink} />
      <path d="M42 51 H74" className={g.line} />
      <path d="M98 48 H138 M132 42 L138 48 L132 54" className={g.blue} />
      <rect x="146" y="34" width="76" height="28" className={g.ink} />
      <path d="M158 49 L164 55 L174 43" className={g.blue} />
      <path d="M184 48 H210" className={g.ink} />
    </svg>
  );
}

/** A map pin over a light grid of latitude and longitude lines, its point in blue. */
function Geolocation() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="10" width="204" height="76" className={g.line} />
      <path d="M80 10 V86 M160 10 V86 M18 76 H222" className={g.dashed} />
      <path d="M120 76 L106 52 A16 16 0 1 1 134 52 Z" className={g.ink} />
      <circle cx="120" cy="44" r="4" className={g.ink} />
      <rect x="117" y="73" width="6" height="6" className={g.blueFill} />
    </svg>
  );
}

/** A browser window with its toolbar, and one puzzle piece docked at the toolbar's right end. */
function Extensions() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="18" y="8" width="204" height="80" className={g.ink} />
      <path d="M18 36 H222" className={g.ink} />
      <rect x="28" y="15" width="150" height="14" className={g.line} />
      <path d="M194 15 H198 A3 3 0 0 1 204 15 H208 V19 A3 3 0 0 1 208 25 V29 H194 V25 A3 3 0 0 0 194 19 Z" className={g.blue} />
      <path d="M30 52 H150 M30 62 H128 M30 72 H140" className={g.line} />
    </svg>
  );
}

/** One site as a box: a request asked for one URL (dashed) and is sent to another of the same site (blue). */
function Rewrite() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="14" y="53" width="6" height="6" className={g.fill} />
      <path d="M20 56 H64" className={g.ink} />
      <rect x="146" y="14" width="76" height="72" className={g.ink} />
      <path d="M146 26 H222" className={g.line} />
      <path d="M64 56 C 86 56, 86 42, 108 42 H196" className={g.dashed} />
      <path d="M64 56 C 86 56, 86 70, 108 70 H196" className={g.blue} />
      <rect x="194" y="39" width="6" height="6" className={g.fill} />
      <rect x="194" y="67" width="6" height="6" className={g.blueFill} />
    </svg>
  );
}

/** A card whose own picture is not drawn yet: one hairline square, the same for each. Exported, so it stays at hand for the next new card. */
export function Pending() {
  return (
    <svg viewBox="0 0 240 96" className={g.svg}>
      <rect x="102" y="30" width="36" height="36" className={g.line} />
    </svg>
  );
}

const GLYPHS: Record<BoxId, (props: GlyphProps) => ReactNode> = {
  cursor: Cursor,
  live: Live,
  notify: Notify,
  spanish: Spanish,
  snapshot: Snapshot,
  batch: Batch,
  wait: Wait,
  act: Act,
  captcha: Captcha,
  sharing: Sharing,
  storage: Storage,
  passkeys: Passkeys,
  policy: Policy,
  consent: Consent,
  health: Health,
  pace: Pace,
  leaves: Leaves,
  browsers: Browsers,
  attach: Attach,
  read: Read,
  camoufox: Camoufox,
  network: Network,
  geolocation: Geolocation,
  extensions: Extensions,
  lighter: Lighter,
  humanize: Humanize,
  export: Export,
  shell: Shell,
  checks: Checks,
  capture: Capture,
  rewrite: Rewrite,
  record: Record,
  remove: Remove,
};
