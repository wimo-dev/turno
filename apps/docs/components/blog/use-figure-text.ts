"use client";

import { useI18n } from "fumadocs-ui/contexts/i18n";
import { blogText } from "./text";

/** The words of a post's figure controls in the page's language, for the client parts of a figure. */
export function useFigureText() {
  return blogText(useI18n().locale ?? "en").figure;
}
