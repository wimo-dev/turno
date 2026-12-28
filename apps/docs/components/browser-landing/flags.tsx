import type { ReactNode } from "react";

/** A flag and the value it takes, as a sentence of copy.ts names it: "--last-click true". */
const FLAG = /(--[a-z][a-z-]*(?: (?:true|false|full|visual)(?![\w-]))?)/;

/**
 * A sentence of copy with the command-line flags it names set as code and kept whole on a line:
 * a line of prose would otherwise break between the two hyphens.
 */
export function withFlags(text: string): ReactNode[] {
  return text.split(FLAG).map((part, i) =>
    i % 2 ? (
      <code key={`${i}${part}`} style={{ whiteSpace: "nowrap", fontFamily: "var(--mono)", fontSize: "0.92em" }}>
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/** A command in the parts a line may break between: before each of its flags. */
export function commandParts(cmd: string): string[] {
  return cmd.split(/ (?=--)/);
}
