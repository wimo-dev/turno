"use client";

import { useEffect, useRef, useState } from "react";
import type { InstallCopy, InstallStep } from "./copy";
import s from "./install.module.css";
import { useTabList } from "./tabs";

/*
 * "On your machine in two commands": two ways in as a tab list (on its own, with turno), the
 * agents it sets itself up for, and a prompt to copy for the reader's agent. The button says
 * when the prompt is copied, and a live region says it to screen readers.
 */

const WAYS = ["alone", "turno"] as const;
type Way = (typeof WAYS)[number];

export function Install({ copy: t, noNodeHref, agents }: { copy: InstallCopy; noNodeHref: string; agents: readonly string[] }) {
  const [way, setWay] = useState<Way>("alone");
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  const tabs = useTabList(WAYS, way, setWay);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copyPrompt = () => {
    void navigator.clipboard?.writeText(t.agent.prompt).catch(() => {});
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 2200);
  };

  return (
    <section id="install" aria-labelledby="install-title" className={s.section}>
      <div className={s.head}>
        <h2 id="install-title" className={s.title} data-reveal="hd">
          {t.title.before}
          <em>{t.title.em}</em>
        </h2>
        <div {...tabs.list} aria-label={t.ways} className={s.tabs}>
          {WAYS.map((id) => (
            <button key={id} type="button" {...tabs.tab(id)} className={s.tab} onClick={() => setWay(id)}>
              {id === "alone" ? t.alone : t.turno}
            </button>
          ))}
        </div>
      </div>

      <div className={s.grid}>
        <div {...tabs.panel("alone")} hidden={way !== "alone"} className={s.steps}>
          <Steps steps={t.aloneSteps} />
          <a href={noNodeHref} className={s.noNode}>
            {t.noNode}
          </a>
        </div>
        <div {...tabs.panel("turno")} hidden={way !== "turno"} tabIndex={0} className={s.steps}>
          <Steps steps={t.turnoSteps} />
        </div>

        <div className={s.side}>
          <div className={s.agents}>
            <span className={s.label}>{t.setsUp}</span>
            <ul className={s.chips}>
              {agents.map((agent) => (
                <li key={agent}>{agent}</li>
              ))}
              <li>{t.anyClient}</li>
            </ul>
          </div>
          <div className={s.prompt}>
            <span className={s.promptTitle}>{t.agent.title}</span>
            <p className={s.promptText}>{t.agent.shown}</p>
            <button type="button" className={s.promptButton} onClick={copyPrompt}>
              {copied ? t.agent.copied : t.agent.copy}
            </button>
            <span className="tb-sr" aria-live="polite">
              {copied ? t.agent.copied : ""}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

function Steps({ steps }: { steps: InstallStep[] }) {
  return steps.map((step) => (
    <div key={step.cmd} className={s.step}>
      <code className={s.cmd}>
        <span aria-hidden="true">$</span>
        {step.cmd}
      </code>
      <span className={s.stepText}>{step.text}</span>
    </div>
  ));
}
