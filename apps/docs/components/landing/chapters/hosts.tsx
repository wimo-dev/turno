"use client";

import { type CSSProperties, useEffect, useState } from "react";
import { type Lang, landingCopy } from "../copy";
import { AccountPill, toneProps } from "../kit";
import { BEAT } from "../story";
import s from "./hosts.module.css";
import { type ChapterCommand, type PictureProps, useDrawBeats } from "./section";
import { TRAVEL, usePhase } from "./stage";

/*
 * Chapter 6: hosts, as docs/guides/several-machines.mdx describes them. The columns are places
 * here, not accounts, the way the last chapter's are: three machines, in the order `turno host
 * list` prints them (this machine first, then each host in config.toml). The accounts keep their
 * colors inside each machine: the same two profiles live on all three.
 * `turno host add` asks the host over SSH, writes [hosts.<name>] and prints what it found
 * (cli/commands/host.ts add, core/remote.ts probeHost). `turno host list` prints a header and one
 * row per machine; on a narrow terminal it drops turno-browser first, then orca, and the last
 * column wraps under itself (host.ts renderHosts, core/cli/style.ts tableRows): the printout under
 * the bar does the same on a narrow picture. `turno <profile> --on <host>` moves the folder under
 * the host's home and opens a terminal in the host's Orca workspace, or a tmux session without
 * Orca (cli/launch-on.ts). Every printed line is quoted from the guide.
 */

const HERE = "/Users/me/code/app";
const THERE = "/home/me/code/app";

/** The machines, in the order `turno host list` prints them. */
const MACHINES = ["laptop", "devbox", "desk"] as const;
type Machine = (typeof MACHINES)[number];

/** `turno host list`, word for word from the guide: header, then local, devbox, desk (other). */
const TABLE: { host: string; other?: boolean; cells: [string, string, string, string, string] }[] = [
  { host: "local", cells: ["local", "0.13.1", "0.20.0", "1.4.2", "personal, work"] },
  { host: "devbox", cells: ["yes", "0.13.1", "0.20.0", "1.4.2", "personal, work"] },
  { host: "desk", other: true, cells: ["yes", "0.13.1", "0.20.0", "1.4.2", "personal, work"] },
];
const HEADER = ["host", "reach", "turno", "turno-browser", "orca", "profiles"];
/** The column each cell sits in, so a narrow picture can drop the ones a narrow terminal drops. */
const COLS = ["host", "reach", "turno", "browser", "orca", "profiles"];

export const HOSTS_TEXT = {
  en: {
    figure: "Three machines with the same two profiles: this laptop, and the hosts devbox and desk. Choose a command to run it here.",
    local: "local, this machine",
    notHost: "not a host yet",
    asking: "asked over SSH",
    host: "a host",
    other: "a host, someone else's",
    reach: "reach yes",
    none: "no [hosts] yet",
    toward: "→ devbox",
    list: "turno host list",
  },
  es: {
    figure: "Tres máquinas con los mismos dos perfiles: esta laptop y los hosts devbox y desk. Elige un comando para correrlo aquí.",
    local: "local, esta máquina",
    notHost: "todavía no es host",
    asking: "se le pregunta por SSH",
    host: "un host",
    other: "un host de otra persona",
    reach: "reach yes",
    none: "todavía no hay [hosts]",
    toward: "→ devbox",
    list: "turno host list",
  },
};

/** The section's commands from copy.ts: all three are typed in a shell. */
export function hostsCommands(lang: Lang): ChapterCommand[] {
  return landingCopy(lang).sections.hosts.commands.map((command) => ({ ...command, prompt: "$" }));
}

const HALF = TRAVEL / 2;
const BEATS: Record<number, number[]> = {
  // type, devbox is asked over SSH, the entry is written, what devbox answered
  0: [4, 2, 2, 1],
  // type, the header and this machine, both hosts at once (they are asked at the same time)
  1: [4, 1, 2, 1],
  // type, the agent's terminal is about to open here, travel to the hairline, on to devbox, opened
  2: [4, 3, HALF, HALF + 1, 1],
};

type Head = { sub: string; host: boolean };

export default function HostsPicture({ lang, chosen, run, drawn, armed, reduced, say }: PictureProps) {
  const t = HOSTS_TEXT[lang];
  const beats = BEATS[chosen] ?? BEATS[0]!;
  const phase = usePhase(`${chosen}-${run}`, beats, run > 0, reduced);
  const p = run > 0 ? phase : 0;
  const drawing = useDrawing(drawn, reduced);

  // The line under the picture: the command as typed and what turno printed.
  let cmd = "turno host add devbox --orca devbox";
  let result: string | undefined;
  if (chosen === 0) {
    if (p === 2) result = "+ [hosts.devbox] in ~/.config/turno/config.toml";
    if (p >= 3) result = "devbox answers: turno 0.13.1, turno-browser 0.20.0, Orca 1.4.2, home /home/me";
  } else if (chosen === 1) {
    cmd = "turno host list";
  } else {
    cmd = "cd ~/code/app && turno work --on devbox";
    if (p >= 4) result = "opened work on devbox in Orca (app)";
  }
  useEffect(() => {
    if (run > 0) say({ prompt: "$", cmd, result });
  }, [run, cmd, result, say]);

  // What each machine is to turno right now.
  const heads: Record<Machine, Head> = {
    laptop: { sub: t.local, host: true },
    devbox: { sub: t.host, host: true },
    desk: { sub: t.other, host: true },
  };
  let bar = { text: '[hosts.devbox]  [hosts.desk] owner = "other"', end: undefined as string | undefined };
  if (chosen === 0) {
    heads.desk = { sub: t.notHost, host: false };
    heads.devbox = p >= 2 ? { sub: t.host, host: true } : { sub: p === 1 ? t.asking : t.notHost, host: false };
    bar = p >= 2 ? { text: '[hosts.devbox] orca = "devbox"', end: 'home = "/home/me"' } : { text: t.none, end: undefined };
  }
  if (chosen === 1 && p >= 2) {
    heads.devbox.sub = t.reach;
    heads.desk.sub = t.reach;
  }

  // The printout under the bar: a dashed place before any list, then the rows as they print.
  const rows = chosen === 1 ? (p >= 2 ? 3 : p >= 1 ? 1 : 0) : chosen === 2 ? 3 : 0;
  const vacant = chosen === 0;

  // The agent's terminal: it starts here, crosses at the hairline, and opens on devbox.
  const agent = chosen === 2 && p >= 1;
  const moved = p >= 2;
  const opened = chosen === 2 && p >= 4;

  return (
    <div className={s.wrap}>
      <div className={s.stage} data-cut={(run > 0 && p === 0) || undefined} data-wait={(armed && !drawn) || undefined} data-drawing={drawing || undefined}>
        {MACHINES.map((name, i) => (
          <div key={name} className={s.head} data-col={i}>
            <span className={s.place} data-host={heads[name].host || undefined}>
              {name}
            </span>
            <span className={s.sub}>{heads[name].sub}</span>
          </div>
        ))}
        <span aria-hidden className={s.divider} data-at={1} />
        <span aria-hidden className={s.divider} data-at={2} />
        {MACHINES.map((name, i) => (
          <div key={name} className={s.machine} data-col={i} data-host={heads[name].host || undefined} style={{ "--i": i } as CSSProperties}>
            <span className={s.profiles}>
              <AccountPill tone="personal" quiet>
                personal
              </AccountPill>
              <AccountPill tone="work" quiet={!(opened && name === "devbox")}>
                work
              </AccountPill>
            </span>
          </div>
        ))}
        <div className={s.layer}>
          {agent ? (
            <div className={s.mover} style={{ "--col": moved ? 1 : 0 } as CSSProperties} data-travel={p === 2 || p === 3 || undefined}>
              <div className={s.agent} {...toneProps("work")}>
                <span className={s.agentHead}>
                  <span className={s.agentName}>
                    <span aria-hidden>●</span> work
                  </span>
                  <span className={s.agentVia}>{opened ? "Orca (app)" : t.toward}</span>
                </span>
                <span className={s.agentPath}>{p >= 3 ? THERE : HERE}</span>
              </div>
            </div>
          ) : null}
        </div>
        <div className={s.bar}>
          <div aria-hidden className={s.barLine} />
          <p className={s.barCaption}>
            <span className={s.barName}>config.toml</span>
            <span className={s.barText}>{bar.text}</span>
            {bar.end ? <span className={s.barEnd}>{bar.end}</span> : null}
          </p>
        </div>
        <div className={s.below} data-vacant={vacant || undefined} data-quiet={chosen === 2 || undefined}>
          {vacant ? <span className={s.vacantLabel}>{t.list}</span> : null}
          <div className={s.table} aria-hidden={vacant || rows === 0 || undefined}>
            <div className={s.row} data-head data-shown={rows >= 1 || undefined}>
              {HEADER.map((cell, c) => (
                <span key={cell} className={s.cell} data-col={COLS[c]}>
                  {cell}
                </span>
              ))}
            </div>
            {TABLE.map((row, r) => (
              <div key={row.host} className={s.row} data-shown={rows >= (r === 0 ? 1 : 3) || undefined}>
                <span className={s.cell} data-col="host">
                  {row.host}
                  {row.other ? <span className={s.muted}> (other)</span> : null}
                </span>
                {row.cells.map((cell, c) => (
                  <span key={COLS[c + 1]} className={s.cell} data-col={COLS[c + 1]}>
                    {cell}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** True for the beats the picture spends drawing itself, as the stage counts them. */
function useDrawing(drawn: boolean, reduced: boolean): boolean {
  const [drawing, setDrawing] = useState(false);
  const beats = useDrawBeats();
  useEffect(() => {
    if (!drawn || reduced) return;
    setDrawing(true);
    const timer = setTimeout(() => setDrawing(false), (beats + 2) * BEAT);
    return () => clearTimeout(timer);
  }, [drawn, reduced, beats]);
  return drawing;
}
