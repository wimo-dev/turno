import type { CursorMode } from "./settings.js";

/**
 * How the agent shows itself in the browser: identity.json `presence` or `--presence`. For now
 * each level picks one of the agent cursor's modes (`cursorModeOf`). `off` (the default) keeps
 * the page untouched: Chrome itself draws while someone can see the browser, as the cursor's
 * `auto` always did.
 */
export const PRESENCE_LEVELS = ["auto", "visual", "balanced", "fast", "off"] as const;
export type PresenceLevel = (typeof PRESENCE_LEVELS)[number];

/** The level each value of the deprecated `cursor` setting stands for. */
export const PRESENCE_OF_CURSOR: Readonly<Record<CursorMode, PresenceLevel>> = {
  on: "visual",
  off: "fast",
  auto: "auto",
};

/** What `--cursor`, on the server or in `set`, prints once. */
export const CURSOR_DEPRECATED = "--cursor is deprecated: use --presence (on is visual, off is fast, auto is auto)";

/** One place a level can come from: the flags or identity.json, each with the old `cursor`. */
interface PresenceSource {
  presence?: PresenceLevel;
  cursor?: CursorMode;
}

/**
 * The level of the first source that sets one, flags before identity.json. In each source
 * `presence` wins over the `cursor` it replaces (mapped by `PRESENCE_OF_CURSOR`); `"off"` when
 * none sets either.
 */
export function presenceOf(...sources: (PresenceSource | undefined)[]): PresenceLevel {
  for (const s of sources) {
    if (s?.presence !== undefined) return s.presence;
    if (s?.cursor !== undefined) return PRESENCE_OF_CURSOR[s.cursor];
  }
  return "off";
}

/** The agent cursor a level runs: `visual` the in-page arrow, `fast` nothing, the rest Chrome's own. */
export function cursorModeOf(level: PresenceLevel): CursorMode {
  return level === "visual" ? "on" : level === "fast" ? "off" : "auto";
}
