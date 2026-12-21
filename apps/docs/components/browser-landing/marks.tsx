import type { ReactNode } from "react";
import { CLAUDE, COPILOT, CURSOR, GEMINI } from "./marks-data";
import s from "./marks.module.css";

/*
 * The marks of the agents, the driver and the browsers: a white rounded tile with the mark and
 * the name under it (or beside it, `row`). Agents whose mark is a simple path are inline SVG; the
 * others are the files in /browser/logos/. Camoufox has no file here and keeps its letters.
 *
 * Every mark here is a trademark of its owner (Claude: Anthropic, PBC; Cursor: Anysphere, Inc.;
 * Copilot: GitHub, Inc.; Gemini and Antigravity: Google LLC; the files: see THIRD_PARTY_NOTICES.md).
 * They are shown only to identify the product the page names and are not covered by this
 * project's license. The path data of the four inline marks is in marks-data.ts, which is the file
 * marked as theirs.
 */

const LOGO = "/browser/logos";

function Logo({ file }: { file: string }) {
  return <img src={`${LOGO}/${file}`} alt="" width={30} height={30} />;
}

function Path({ d, fill, size = 24 }: { d: string; fill: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** The mark of each agent, driver and browser the page names. */
const ICONS: Record<string, ReactNode> = {
  "Claude Code": <Path d={CLAUDE} fill="#D97757" />,
  Codex: <Logo file="openai.png" />,
  Cursor: <Path d={CURSOR} fill="#000" />,
  "Copilot CLI": <Path d={COPILOT} fill="#000" size={25} />,
  "Gemini CLI": <Path d={GEMINI} fill="#8E75B2" />,
  "Antigravity CLI": <Logo file="antigravity.png" />,
  Playwright: <Logo file="playwright.png" />,
  Chrome: <Logo file="chrome.png" />,
  Brave: <Logo file="brave.png" />,
  Edge: <Logo file="edge.png" />,
  Lightpanda: <Logo file="lightpanda.png" />,
  Camoufox: <span className={s.letters}>Cf</span>,
};

export function Mark({ name, row, on }: { name: string; row?: boolean; on?: boolean }) {
  return (
    <span className={`${s.mk} ${row ? s.row : ""} ${on ? s.on : ""}`} data-blip="">
      <span className={s.tile}>{ICONS[name]}</span>
      {name}
    </span>
  );
}
