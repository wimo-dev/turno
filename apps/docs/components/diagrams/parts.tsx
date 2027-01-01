import { Fragment, type ReactNode } from "react";
import k from "./kit.module.css";
import { Orb } from "@/components/brand/orb";
import { openHyphens } from "@/components/docs/head-parts";

/** An identity of the examples that has colors of its own. */
export type Identity = "work" | "personal" | "client";

/** Whose part it is: the agent's, in the identity's colors, or the person's, in amber. */
export type Tone = "agent" | "you";

type Word = string | { code: string | string[] };

/**
 * Words of a figure, as the page writes them. `{ code: "--last-click" }` is what a machine writes:
 * it is set in mono and never translated; a long name in pieces, `{ code: ["browser_", "tabs"] }`,
 * is one name that may break between them. A list mixes both, and its parts are joined with a
 * space, except before a mark such as a period or a comma: no part needs a space at its ends.
 */
export type Words = Word | Word[];

const PALETTES: Record<Identity, string> = { work: "tb-pal-w", personal: "tb-pal-p", client: "tb-pal-c" };

/** The class that puts a part of a figure in an identity's colors. */
export function paletteOf(identity: Identity): string {
  return PALETTES[identity];
}

/** The words as they are drawn. With `display` the plain ones are in the display face, so their hyphens get their air. */
export function say(words: Words, display = false): ReactNode {
  const list = Array.isArray(words) ? words : [words];
  return list.map((word, i) => (
    // The words of a label never change order, so the index is a stable key.
    <Fragment key={i}>
      {i > 0 && !(typeof word === "string" && /^[.,;:!?)]/.test(word)) ? " " : null}
      {typeof word === "string" ? (
        display ? (
          openHyphens(word)
        ) : (
          word
        )
      ) : (
        <span
          className={Array.isArray(word.code) ? `${k.code} ${k.pieces}` : k.code}
          translate="no"
        >
          {Array.isArray(word.code)
            ? word.code.map((piece, j) => (
                <Fragment key={j}>
                  {j > 0 ? <wbr /> : null}
                  <span className={k.piece}>{piece}</span>
                </Fragment>
              ))
            : word.code}
        </span>
      )}
    </Fragment>
  ));
}

/** The person: an orb in amber with a head and shoulders. The words beside it say "you". */
export function You({ size }: { size: number }) {
  return (
    <Orb size={size} cursor={false} dial={false} className={k.sun}>
      <svg className={k.person} viewBox="0 0 20 20" fill="none" focusable="false">
        <circle cx="10" cy="6.4" r="3.4" />
        <path d="M3.5 17c.6-3.7 3.2-5.4 6.5-5.4s5.9 1.7 6.5 5.4" />
      </svg>
    </Orb>
  );
}

/** Who has a step or a span: the orb with the agent's cursor, or the person. */
export function Who({ tone, size }: { tone: Tone; size: number }) {
  return tone === "you" ? <You size={size} /> : <Orb size={size} cursor dial={false} />;
}

/**
 * How something went: a green tick or a cross in the warning color, always with its words, so the
 * color and the mark never speak alone.
 */
export function Outcome({ how, children }: { how: "done" | "stops"; children: ReactNode }) {
  return (
    <span className={how === "done" ? k.done : k.stops}>
      <svg className={k.mark} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        {how === "done" ? <path d="M3.5 8.4l3 3 6-6.4" /> : <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />}
      </svg>
      <span>{children}</span>
    </span>
  );
}

/** A stretch of a line a machine reads or writes: as it stands, a mark, or what the mark stands for, in words. */
export type WrittenPiece = string | { mark: string } | { stands: string };

/** A line a machine reads or writes. What a mark stands for is named, never written out. */
export function Written({ pieces }: { pieces: WrittenPiece[] }) {
  return (
    <span className={k.written}>
      {pieces.map((piece, i) =>
        // The stretches of a line never change order, so the index is a stable key.
        typeof piece === "object" && "stands" in piece ? (
          <span key={i} className={k.stands}>
            {piece.stands}
          </span>
        ) : typeof piece === "object" ? (
          <mark key={i} translate="no">
            {piece.mark}
          </mark>
        ) : (
          <span key={i} translate="no">
            {/* An address breaks after its scheme and its path, before it breaks inside a name. */}
            {piece.split(/(?<=\/\/|[?&])/).map((part, j) => (
              <Fragment key={j}>
                {j > 0 ? <wbr /> : null}
                {part}
              </Fragment>
            ))}
          </span>
        ),
      )}
    </span>
  );
}
