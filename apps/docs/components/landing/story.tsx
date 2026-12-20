"use client";

import { useEffect, useState } from "react";

/** The tempo of the pictures: every stepped change lands on a multiple of this, in ms. */
export const BEAT = 125;

/** True while the reader asks for reduced motion; false on the server and before hydration. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}
