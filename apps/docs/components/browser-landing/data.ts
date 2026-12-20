/*
 * The values of the landing that are not words: the identities, the moments of the hero and the
 * problems they map to, where the agent's cursor points in each moment and the kind of each step.
 * The words are in copy.ts.
 */

export const IDENTITIES = ["school", "work", "personal"] as const;
export type Identity = (typeof IDENTITIES)[number];

/** The agent each identity of the demo is driven by (sample data of the hero). */
export const AGENT_OF: Record<Identity, string> = { school: "Claude Code", work: "Codex", personal: "Cursor" };

/** The moments of the hero, in the order they play. */
export const MOMENTS = ["signed", "vault", "click", "tabs", "replay"] as const;
export type MomentId = (typeof MOMENTS)[number];

/** The problems of "Start from your problem", in their order. */
export const CHAPTERS = ["identities", "vault", "control", "tabs", "replay"] as const;
export type ChapterId = (typeof CHAPTERS)[number];

/** Picking a moment in the hero opens its problem below, and the other way round. */
export const CHAPTER_OF: Record<MomentId, ChapterId> = {
  signed: "identities",
  vault: "vault",
  click: "control",
  tabs: "tabs",
  replay: "replay",
};
export const MOMENT_OF: Record<ChapterId, MomentId> = {
  identities: "signed",
  vault: "vault",
  control: "click",
  tabs: "tabs",
  replay: "replay",
};

export function nextMoment(id: MomentId): MomentId {
  return MOMENTS[(MOMENTS.indexOf(id) + 1) % MOMENTS.length] ?? "signed";
}

/** Where the agent's cursor points in the page of each moment, as left and top in the pane. */
export const CURSOR_AT: Record<MomentId, [string, string]> = {
  signed: ["80%", "11%"],
  vault: ["26%", "60%"],
  click: ["19.5%", "86%"],
  tabs: ["14%", "21%"],
  replay: ["45%", "56%"],
};

/** The kind of each step in the side panel, which sets the color of its dot. */
export type StepKind = "nav" | "read" | "act" | "you" | "ok";
export const STEP_KINDS: Record<MomentId, [StepKind, StepKind, StepKind]> = {
  signed: ["nav", "read", "act"],
  vault: ["nav", "act", "ok"],
  click: ["nav", "read", "you"],
  tabs: ["read", "ok", "nav"],
  replay: ["act", "read", "ok"],
};

/** The tilt of each small window around the hero (the moment it stands for). */
export const SATELLITE_TILT: Record<MomentId, number> = { signed: -6, vault: 4, click: -4, tabs: 6, replay: -5 };
