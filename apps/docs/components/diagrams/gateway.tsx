import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * Before and after: eight sessions that each start their own six MCP servers, and the same
 * eight sessions behind one gateway. The numbers are the benchmark's (BENCHMARKS.md). Without
 * turno is the baseline (neutral servers), with turno the subject (the gateway and its servers
 * in the accent). The fans are drawn in one stretched SVG; every word is text outside it.
 */
const TEXT: Record<string, Record<string, string>> = {
  en: {
    title: "Without turno and with turno",
    label: "Eight agent sessions with six MCP servers each, without turno and with turno",
    before: "Without turno",
    beforeNote: "every session starts its own copy of every server",
    beforeTotal: "56 processes · 3,163 MiB",
    after: "With turno",
    afterNote: "one gateway, each server started once, on first use",
    afterTotal: "8 processes · 847 MiB",
    afterIdle: "1 process · 103 MiB while the servers sit idle",
    sessions: "8 sessions",
    servers: "6 servers",
  },
  es: {
    title: "Sin turno y con turno",
    label: "Ocho sesiones de agentes con seis servidores MCP cada una, sin turno y con turno",
    before: "Sin turno",
    beforeNote: "cada sesión arranca su propia copia de cada servidor",
    beforeTotal: "56 procesos · 3,163 MiB",
    after: "Con turno",
    afterNote: "un gateway, cada servidor una sola vez, al primer uso",
    afterTotal: "8 procesos · 847 MiB",
    afterIdle: "1 proceso · 103 MiB con los servidores inactivos",
    sessions: "8 sesiones",
    servers: "6 servidores",
  },
};

const SESSIONS = Array.from({ length: 8 }, (_, i) => i);
const SERVERS = Array.from({ length: 6 }, (_, i) => i);

/** Lines from `from` points to `to` points across a 320 x 34 box, each from a column center. */
function Fan({ from, to }: { from: number; to: number }) {
  const x = (i: number, n: number) => ((i + 0.5) / n) * 320;
  const paths = from > to ? SESSIONS.map((i) => [x(i, from), x(0, to)]) : SERVERS.map((i) => [x(0, from), x(i, to)]);
  return (
    <svg className={s.fan} viewBox="0 0 320 34" preserveAspectRatio="none" aria-hidden="true">
      {paths.map(([a, b]) => (
        <path key={`${a}-${b}`} d={`M ${a} 0 C ${a} 20, ${b} 14, ${b} 34`} fill="none" stroke="currentColor" strokeWidth="1.3" vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}

export function GatewayDiagram({ lang = "en" }: { lang?: string }) {
  const t = TEXT[lang] ?? TEXT.en!;
  return (
    <DiagramFrame title={t.title!} description={t.label}>
      <div className={s.gw}>
        <div className={s.gwPanel}>
          <span className={s.t}>{t.before}</span>
          <span className={s.n}>{t.beforeNote}</span>
          <div className={s.cols} aria-hidden="true">
            {SESSIONS.map((session) => (
              <div key={session} className={s.colm}>
                <span className={s.sess} />
                {SERVERS.map((server) => (
                  <span key={server} className={`${s.srv} ${s.c0}`} />
                ))}
              </div>
            ))}
          </div>
          <span className={s.gwCap}>
            {t.sessions} × {t.servers}
          </span>
          <span className={s.total}>{t.beforeTotal}</span>
        </div>

        <div className={s.gwPanel}>
          <span className={s.t}>{t.after}</span>
          <span className={s.n}>{t.afterNote}</span>
          <div className={s.cols} aria-hidden="true">
            {SESSIONS.map((session) => (
              <div key={session} className={s.colm}>
                <span className={s.sess} />
              </div>
            ))}
          </div>
          <Fan from={8} to={1} />
          <span className={`${s.bx} ${s.acc} ${s.gwHub}`}>mcpd · 127.0.0.1</span>
          <Fan from={1} to={6} />
          <div className={s.servers} aria-hidden="true">
            {SERVERS.map((server) => (
              <span key={server} className={`${s.srv} ${s.c1}`} />
            ))}
          </div>
          <span className={s.gwCap}>
            {t.sessions} · mcpd · {t.servers}
          </span>
          <span className={s.total}>{t.afterTotal}</span>
          <span className={s.n}>{t.afterIdle}</span>
        </div>
      </div>
    </DiagramFrame>
  );
}
