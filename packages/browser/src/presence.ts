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

/**
 * The agent cursor a level runs: `visual` the in-page arrow, `fast` none while the agent works (the
 * host gives it the still light for a person, `personOnly`), the rest Chrome's own.
 */
export function cursorModeOf(level: PresenceLevel): CursorMode {
  return level === "visual" ? "on" : level === "fast" ? "off" : "auto";
}

/**
 * The identity colors: six palettes tuned by hand, each the identity's color and its two
 * neighbours on the wheel. Sun and red are the state colors and belong to no identity. The hash
 * picks by position (`paletteOf`): adding, removing or moving one changes every unpinned identity.
 */
export const PALETTE_NAMES = ["ocean", "fern", "violet", "orchid", "moss", "slate"] as const;
export type PaletteName = (typeof PALETTE_NAMES)[number];
export type PaletteColors = readonly [primary: string, neighbour: string, neighbour: string];

export const PALETTES: Readonly<Record<PaletteName, PaletteColors>> = Object.freeze({
  ocean: Object.freeze(["#2457F5", "#19B6E6", "#45E0C0"] as const),
  fern: Object.freeze(["#0B7A5E", "#2EA8C9", "#8FD66A"] as const),
  violet: Object.freeze(["#7A3FE0", "#5B5BF5", "#B94FE0"] as const),
  orchid: Object.freeze(["#C2267E", "#E54FA8", "#9A3BD0"] as const),
  moss: Object.freeze(["#5A8F14", "#8CC63F", "#2FA36B"] as const),
  slate: Object.freeze(["#56617A", "#8E9AB5", "#3D4A6B"] as const),
});

/** An identity's palette, and whether identity.json `color` pinned it. */
export interface Palette {
  name: PaletteName;
  colors: PaletteColors;
  pinned: boolean;
}

export function isPaletteName(v: unknown): v is PaletteName {
  return (PALETTE_NAMES as readonly unknown[]).includes(v);
}

/** FNV-1a, 32 bits, over the UTF-8 bytes of the text: the same number on every machine. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h;
}

/**
 * The palette of an identity: the pinned one (identity.json `color`), or else the one its id
 * hashes to (FNV-1a modulo the number of palettes). Every agent session on the identity shares it.
 */
export function paletteOf(identityId: string, pinned?: PaletteName): Palette {
  const name = pinned ?? PALETTE_NAMES[fnv1a(identityId) % PALETTE_NAMES.length]!;
  return { name, colors: PALETTES[name], pinned: pinned !== undefined };
}
