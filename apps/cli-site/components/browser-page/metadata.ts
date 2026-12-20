import type { Metadata } from "next";
import { landingMetadata } from "@/components/routes/metadata";
import { asLang } from "../landing/copy";
import { browserCopy } from "./copy";

/**
 * The title of the turno-browser page (its name and its line) and its description (the line and
 * the hook, whole), with its canonical and language links.
 */
export function browserMetadata(lang: string): Metadata {
  const t = browserCopy(asLang(lang)).hero;
  const line = t.headline.join("");
  const title = `turno-browser: ${line.replace(/\.$/, "")}`;
  const description = `${line} ${t.hook}`;
  return landingMetadata(lang, "/browser", {
    title,
    description,
    openGraph: { title, description },
  });
}
