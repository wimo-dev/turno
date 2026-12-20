/**
 * The site's motion curves (power3.out, power2.out, expo.out) as CSS timing functions, for the
 * Web Animations API. The same values are custom properties in app/brand.css (--tb-ease-*).
 */
export const EASE = {
  power3: "cubic-bezier(0.215, 0.61, 0.355, 1)",
  power2: "cubic-bezier(0.25, 0.46, 0.45, 0.94)",
  power2In: "cubic-bezier(0.55, 0.085, 0.68, 0.53)",
  expo: "cubic-bezier(0.19, 1, 0.22, 1)",
  back: "cubic-bezier(0.34, 1.56, 0.64, 1)",
} as const;

/** power3 out as a function of progress, for values a timing function cannot drive (a count). */
export function easeOut(t: number): number {
  return 1 - (1 - t) ** 3;
}

/** Whether the reader asked for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
