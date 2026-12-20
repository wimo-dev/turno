"use client";

import { type CSSProperties, type PointerEvent, type ReactNode, useId, useRef, useState } from "react";
import { Shot, ZoomDialog, ZoomHint } from "./zoom";
import { useFigureText } from "./use-figure-text";

type Mode = "before" | "split" | "after";

/** A drag that has not yet said whether it is sideways (the divider) or up and down (the page). */
interface Drag {
  id: number;
  x0: number;
  y0: number;
  moving: boolean;
}

/** How far a finger moves before the gesture counts as a drag of the divider or as a scroll. */
const SLOP = 6;

/** Keeps a drag going outside the image; a pointer the browser already let go of cannot be held. */
function capture(el: Element, id: number) {
  try {
    el.setPointerCapture(id);
  } catch {
    // The drag still works while the pointer stays over the image.
  }
}

/**
 * The interactive part of <Compare> (components/blog/compare.tsx): the split, its divider, the
 * three views and the full-size dialog. Without JavaScript the CSS shows both images stacked.
 */
export function CompareView({
  before,
  after,
  beforeLabel,
  afterLabel,
  alt,
  width,
  height,
  start,
  caption,
}: {
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
  alt: string;
  width: number;
  height: number;
  start: number;
  caption?: ReactNode;
}) {
  const t = useFigureText();
  const name = useId();
  const [mode, setMode] = useState<Mode>("split");
  const [pos, setPos] = useState(start);
  const [zoom, setZoom] = useState<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const enlarge = useRef<HTMLButtonElement>(null);
  const drag = useRef<Drag | null>(null);

  const shots = [
    { src: before, label: beforeLabel },
    { src: after, label: afterLabel },
  ];

  const moveTo = (clientX: number) => {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    setPos(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)));
  };

  // A mouse or a pen moves the divider at once. A finger first has to go sideways: up and down
  // is left to the page (touch-action: pan-y), which then cancels the pointer.
  const onDown = (event: PointerEvent<HTMLDivElement>) => {
    if (mode !== "split" || event.button !== 0) return;
    const moving = event.pointerType !== "touch";
    drag.current = { id: event.pointerId, x0: event.clientX, y0: event.clientY, moving };
    if (moving) {
      event.preventDefault();
      capture(event.currentTarget, event.pointerId);
      moveTo(event.clientX);
    }
  };
  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    if (!d.moving) {
      const dx = Math.abs(event.clientX - d.x0);
      const dy = Math.abs(event.clientY - d.y0);
      if (dy > SLOP && dy > dx) {
        drag.current = null;
        return;
      }
      if (dx <= SLOP) return;
      d.moving = true;
      capture(event.currentTarget, event.pointerId);
    }
    moveTo(event.clientX);
  };
  const onUp = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    // A tap puts the divider where the finger was.
    if (d && !d.moving && d.id === event.pointerId) moveTo(event.clientX);
  };

  // In split view the larger side opens first; the dialog can switch to the other one.
  const sideShown = mode === "before" ? 0 : mode === "after" ? 1 : pos >= 50 ? 0 : 1;
  const style = { "--b-pos": `${pos}%`, aspectRatio: `${width} / ${height}` } as CSSProperties;
  const label = (text: string) => (
    <span className="b-compare-label" aria-hidden>
      {text}
    </span>
  );

  return (
    <>
      {/* The pointer drags the divider here; the keyboard uses the range input inside. */}
      <div
        ref={stage}
        className="b-compare-stage"
        data-mode={mode}
        style={style}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onClick={() => {
          if (mode !== "split") setZoom(sideShown);
        }}
      >
        <div className="b-compare-side" data-side="after">
          <Shot shot={shots[1]!} alt={`${alt} (${afterLabel})`} width={width} height={height} />
          {label(afterLabel)}
        </div>
        <div className="b-compare-side" data-side="before">
          <Shot shot={shots[0]!} alt={`${alt} (${beforeLabel})`} width={width} height={height} />
          {label(beforeLabel)}
        </div>
        <div className="b-compare-divider" aria-hidden>
          <span className="b-compare-handle">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M6 4 2 8l4 4M10 4l4 4-4 4" />
            </svg>
          </span>
        </div>
        <input
          type="range"
          className="b-compare-range"
          min={0}
          max={100}
          step={1}
          value={Math.round(pos)}
          aria-label={t.divider(beforeLabel, afterLabel)}
          aria-valuetext={`${beforeLabel} ${Math.round(pos)}%, ${afterLabel} ${100 - Math.round(pos)}%`}
          disabled={mode !== "split"}
          onChange={(event) => setPos(Number(event.target.value))}
        />
      </div>
      <div className="b-compare-bar">
        <div role="radiogroup" aria-label={t.view} className="b-seg">
          {(
            [
              ["before", t.before],
              ["split", t.split],
              ["after", t.after],
            ] as const
          ).map(([value, text]) => (
            <label key={value} className="b-seg-item">
              <input type="radio" name={name} value={value} checked={mode === value} onChange={() => setMode(value)} />
              <span>{text}</span>
            </label>
          ))}
        </div>
        <button ref={enlarge} type="button" className="tb-fb b-fig-btn b-compare-zoom" aria-haspopup="dialog" onClick={() => setZoom(sideShown)}>
          <ZoomHint />
          {t.fullSize}
        </button>
      </div>
      <ZoomDialog
        shots={shots}
        index={zoom ?? sideShown}
        onIndex={setZoom}
        alt={alt}
        width={width}
        height={height}
        caption={caption}
        open={zoom !== null}
        onClose={() => {
          setZoom(null);
          // The image itself is not a stop of the keyboard, so the focus goes to the button.
          enlarge.current?.focus();
        }}
      />
    </>
  );
}
