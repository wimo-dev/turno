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

/** The four measurements of "Lighter on your machine", in their order. */
export const MEASURES = ["memory", "tokens", "time", "replay"] as const;
export type MeasureId = (typeof MEASURES)[number];

/** Each measurement counts down from the value before to the value after. */
export const COUNT: Record<MeasureId, [number, number]> = {
  memory: [875, 385],
  tokens: [12238, 3786],
  time: [16969, 13676],
  replay: [3, 0],
};

/** The memory drawing: 35 blocks of 25 MB; in low-resource mode 15 are in use and one in part. */
export const MEMORY_BLOCKS = 35;
export const MEMORY_IN_USE = 15;

/** The snapshot drawing: 32 lines of these widths (in %), of which the kept ones stay colored. */
export const SNAPSHOT_LINES = 32;
export const SNAPSHOT_WIDTHS = [92, 64, 78, 100, 56, 84, 70, 96, 48, 88, 74, 60, 100, 82, 52, 90];
export const SNAPSHOT_KEPT = [0, 3, 6, 9, 13, 17, 20, 24, 27, 30];

/** The time drawing: the bar of 0.20.0 ends at 13,676 / 16,969 of the bar of 0.19.0. */
export const RACE_SHARE = "80.6%";

/**
 * The replay drawing, from the result file the flows page links (2026-11-30): a row for each of
 * the five variants of the form (normal, moved, shuffled, relabeled, swapped), each row the three
 * replays of its three steps. Before the check, the third step of every swapped replay clicked the
 * wrong element. With it, the relabeled field is refused at the first step, and since a replay
 * stops at a refused step its other two steps are not reached; the swapped button is refused at
 * the third step. 33 steps land on the recorded element, 6 are refused, 6 are not reached.
 */
export const REPLAY_STEPS = 45;
export const REPLAY_WRONG = [38, 41, 44];
export const REPLAY_REFUSED = [27, 30, 33, 38, 41, 44];
export const REPLAY_UNREACHED = [28, 29, 31, 32, 34, 35];
