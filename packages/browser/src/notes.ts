/**
 * The headings of the sections turno adds to a tool's result to say something about the call, not
 * what the tool returned: `withNote`'s, `withTrailer`'s (its title is a `TurnoNote`), the tab
 * governor's, the memory preset's, the live view's; some share their heading with upstream's. A
 * reader of the result, such as `do call --result-only`, sends them to stderr. `test/notes.test.ts`
 * fails on a `### ` heading in the source that is neither here nor in its list of result sections.
 */
export const NOTE_HEADINGS = [
  "Note",
  "Tab governor",
  "Memory",
  "The person's tab",
  "Passkey",
  "Person step still open",
  "Waited for the person",
  "The person used the browser",
  "Paused by the user",
  "Modal state",
  "Events",
  "Downloads",
  "Frames",
  "Proxy",
  "Read mode",
  "Hint",
  "Vault",
  "Policy",
  "Pace",
  "Challenge",
  "Tabs",
  "Nearest on the page",
  "Exit",
] as const;

/** A heading of `NOTE_HEADINGS`. */
export type TurnoNote = (typeof NOTE_HEADINGS)[number];
