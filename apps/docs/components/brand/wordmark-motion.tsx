"use client";

import { useEffect, useRef } from "react";
import { EASE, prefersReducedMotion } from "./ease";
import { meridians, WordmarkParts, type WordmarkProps } from "./wordmark";

/**
 * The wordmark as the landing's hero draws it: the name rises in, the o turns over and comes back
 * as a globe (CSS, app/brand.css), and the globe then sways on its axis, a full sway every 7
 * seconds, while it is on screen. A new value of `flip` turns the globe over once more, as the
 * hero does when the identity changes. With reduced motion it is the still wordmark.
 */
export function AnimatedWordmark({ flip, ...props }: WordmarkProps & { flip?: string | number }) {
  const globe = useRef<SVGSVGElement>(null);
  const m0 = useRef<SVGPathElement>(null);
  const m1 = useRef<SVGPathElement>(null);
  const m2 = useRef<SVGPathElement>(null);
  const flipped = useRef(flip);

  useEffect(() => {
    const paths = [m0.current, m1.current, m2.current];
    const svg = globe.current;
    if (!svg || prefersReducedMotion()) return;
    let frame = 0;
    let visible = true;
    const start = performance.now();
    const sway = (now: number) => {
      const phi = 0.22 * Math.sin(((now - start) / 7000) * Math.PI * 2);
      meridians(phi).forEach((d, i) => paths[i]?.setAttribute("d", d));
      frame = visible ? requestAnimationFrame(sway) : 0;
    };
    const io = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      if (visible && !frame) frame = requestAnimationFrame(sway);
    });
    io.observe(svg);
    frame = requestAnimationFrame(sway);
    return () => {
      io.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    if (flipped.current === flip) return;
    flipped.current = flip;
    const svg = globe.current;
    if (!svg || prefersReducedMotion()) return;
    const animation = svg.animate(
      [
        { transform: "scaleX(1)", easing: EASE.power2In },
        { transform: "scaleX(0)", offset: 0.375, easing: EASE.back },
        { transform: "scaleX(1)" },
      ],
      { duration: 800 },
    );
    return () => animation.cancel();
  }, [flip]);

  return <WordmarkParts {...props} intro globeRef={globe} meridianRefs={[m0, m1, m2]} />;
}
