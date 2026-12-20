"use client";

import { type CSSProperties, type MouseEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useFigureText } from "./use-figure-text";

/*
 * The full-size view of a figure's image (components/blog/figure.tsx and compare.tsx): a native
 * <dialog>, so the browser keeps focus inside it, closes it on Esc and puts the page behind it
 * out of reach. It fills the viewport and the image fits in it; a click on the image shows it at
 * its own size when that is larger, to read the small text of a screenshot. On a phone the image
 * can be pinched and panned: nothing here takes over touch.
 */

/** One image the dialog can show, with an optional version for the dark theme. */
export interface ZoomShot {
  src: string;
  dark?: string;
  label?: string;
}

/** An image and, when given, its dark version: CSS shows the one that matches the theme. */
export function Shot({
  shot,
  alt,
  width,
  height,
  className,
}: {
  shot: ZoomShot;
  alt: string;
  width: number;
  height: number;
  className?: string;
}) {
  const img = (src: string, theme?: "light" | "dark") => (
    // Loaded with the page, like every image on the site (components/mdx.tsx).
    <img
      src={src}
      alt={alt}
      width={width}
      height={height}
      loading="eager"
      decoding="async"
      draggable={false}
      data-theme-only={theme}
      className={className}
    />
  );
  if (!shot.dark) return img(shot.src);
  return (
    <>
      {img(shot.src, "light")}
      {img(shot.dark, "dark")}
    </>
  );
}

export function ZoomDialog({
  shots,
  index,
  onIndex,
  alt,
  width,
  height,
  caption,
  open,
  onClose,
}: {
  shots: ZoomShot[];
  index: number;
  onIndex?: (index: number) => void;
  alt: string;
  width: number;
  height: number;
  caption?: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const t = useFigureText();
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const name = useId();
  // Shown at its own size instead of fit to the screen.
  const [actual, setActual] = useState(false);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      // The close button, not the first image toggle, takes the focus: Esc and Enter both close.
      close.current?.focus();
    } else if (!open && el.open) el.close();
    if (!open) setActual(false);
  }, [open]);

  const shot = shots[index] ?? shots[0]!;

  // A click on the dimmed area closes; on the image it switches between fit and its own size.
  const onStage = (event: MouseEvent<HTMLDivElement>) => {
    const box = stage.current;
    const img = (event.target as HTMLElement).closest("img");
    if (!box || !img) {
      if (event.target === event.currentTarget) dialog.current?.close();
      return;
    }
    const rect = img.getBoundingClientRect();
    // Nothing to gain when the image already shows at its own size.
    if (!actual && rect.width >= width - 1) return;
    const fx = (event.clientX - rect.left) / rect.width;
    const fy = (event.clientY - rect.top) / rect.height;
    setActual(!actual);
    // Keep the point that was clicked under the pointer.
    requestAnimationFrame(() => {
      // With a dark version there are two images, and only the one of the theme has a size.
      const shown = [...box.querySelectorAll("img")].find((el) => el.offsetWidth > 0);
      if (!shown || actual) return;
      box.scrollLeft = fx * shown.offsetWidth - box.clientWidth / 2;
      box.scrollTop = fy * shown.offsetHeight - box.clientHeight / 2;
    });
  };

  return (
    <dialog
      ref={dialog}
      className="b-zoom-dialog"
      aria-label={shot.label ? `${alt} (${shot.label})` : alt}
      onClose={onClose}
      onKeyDown={(event) => {
        // Left and right flip between the images, to see what changed in place. The radios
        // already move with the arrows, and at its own size the arrows scroll the image.
        if (shots.length < 2 || actual || (event.target as HTMLElement).matches("input")) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const step = event.key === "ArrowRight" ? 1 : -1;
        onIndex?.((index + step + shots.length) % shots.length);
      }}
      onClick={(event) => {
        // The dimmed area around the image and its bar: a click there closes.
        const target = event.target as HTMLElement;
        if (target === event.currentTarget || target.classList.contains("b-zoom-bar")) dialog.current?.close();
      }}
    >
      <div className="b-zoom-bar">
        {shots.length > 1 ? (
          <div role="radiogroup" aria-label={t.image} className="b-seg b-seg-dark">
            {shots.map((s, i) => (
              <label key={`${i}-${s.src}`} className="b-seg-item">
                <input type="radio" name={name} checked={i === index} onChange={() => onIndex?.(i)} />
                <span>{s.label ?? `${t.image} ${i + 1}`}</span>
              </label>
            ))}
          </div>
        ) : (
          <span />
        )}
        <button ref={close} type="button" className="b-zoom-close" onClick={() => dialog.current?.close()}>
          {t.close}
          <kbd aria-hidden>Esc</kbd>
        </button>
      </div>
      {/* The keyboard closes with Esc or the close button; the click is for the pointer. */}
      <div
        ref={stage}
        className="b-zoom-stage"
        data-actual={actual || undefined}
        style={{ "--b-w": width, "--b-h": height } as CSSProperties}
        onClick={onStage}
      >
        {open ? <Shot shot={shot} alt={alt} width={width} height={height} className="b-zoom-img" /> : null}
      </div>
      {caption ? (
        <div className="b-caption b-zoom-caption">
          <span className="b-caption-label" />
          <span className="b-caption-text">{caption}</span>
        </div>
      ) : null}
    </dialog>
  );
}

/** The image of a <Figure>, as a button that opens it full size. */
export function ZoomImage({
  src,
  dark,
  alt,
  width,
  height,
  caption,
}: {
  src: string;
  dark?: string;
  alt: string;
  width: number;
  height: number;
  caption?: ReactNode;
}) {
  const t = useFigureText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const shot = { src, dark };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="b-zoom"
        aria-haspopup="dialog"
        aria-label={t.openFull(alt)}
        onClick={() => setOpen(true)}
      >
        <Shot shot={shot} alt="" width={width} height={height} />
        <ZoomHint />
      </button>
      <ZoomDialog
        shots={[shot]}
        index={0}
        alt={alt}
        width={width}
        height={height}
        caption={caption}
        open={open}
        onClose={() => {
          setOpen(false);
          trigger.current?.focus();
        }}
      />
    </>
  );
}

/** The corner mark that says an image opens larger: two arrows apart. */
export function ZoomHint() {
  return (
    <span className="b-zoom-hint" aria-hidden>
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
      </svg>
    </span>
  );
}
