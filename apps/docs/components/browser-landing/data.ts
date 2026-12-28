/*
 * The values of the landing that are not words: the identities, the moments of the hero and the
 * problems they map to, where the agent's cursor points in each moment and the kind of each step.
 * The words are in copy.ts.
 */

export const IDENTITIES = ["work", "personal", "client"] as const;
export type Identity = (typeof IDENTITIES)[number];

/** The agent each identity of the demo is driven by (sample data of the hero). */
export const AGENT_OF: Record<Identity, string> = { work: "Claude Code", personal: "Cursor", client: "Codex" };

/**
 * The agent's name as its arrow carries it in the page: the short one (the product shortens
 * "Claude Code" to "Claude" on the arrow and keeps the full name elsewhere).
 */
export const ARROW_OF: Record<Identity, string> = { work: "Claude", personal: "Cursor", client: "Codex" };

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
  signed: ["80%", "16%"],
  vault: ["26%", "65%"],
  click: ["19.5%", "89%"],
  tabs: ["14%", "26%"],
  replay: ["45%", "61%"],
};

/**
 * What the notch at the top of the page says in each moment: the page being read, a sign-in from
 * the vault, a last click that is the person's, the agent thinking between calls, and a run
 * that ended (a replayed flow). Its words are in copy.ts.
 */
export type NotchKind = "read" | "login" | "turn" | "thinking" | "done";
export const NOTCH_OF: Record<MomentId, NotchKind> = {
  signed: "read",
  vault: "login",
  click: "turn",
  tabs: "thinking",
  replay: "done",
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

/**
 * The "lean" drawing. Tokens: three ordinary pages of the snapshot table (Hacker News, a GitHub
 * repository page, Wikipedia search results; 2026-11-25), whole and as the agent gets them, and
 * the long article that opens as a table of contents. Click: the median browser_click before and
 * with the wait that ends when the page is done (0.11.0, 2026-11-30).
 */
export const LEAN_TOKENS: [number, number] = [36959, 14547];
export const LEAN_TOKENS_SHARE = "39.4%";
export const LEAN_ARTICLE: [number, number] = [128673, 849];
export const LEAN_CLICK: [number, number] = [842, 419];
export const LEAN_CLICK_SHARE = "49.8%";

/**
 * The "input" drawing: the delay before each key of the typed line, in ms, taken in turn; a key
 * that starts a word waits WORD_GAP more.
 */
export const KEY_GAPS = [70, 95, 60, 110, 80, 65, 120, 75, 90, 60, 105, 85];
export const WORD_GAP = 190;
