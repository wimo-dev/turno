import type { Metadata } from "next";
import { landingMetadata } from "@/components/routes/metadata";
import { asLang } from "../landing/copy";
import { browserCopy } from "./copy";

/** The title and description of the turno-browser page (its line, whole), and its canonical and language links. */
export function browserMetadata(lang: string): Metadata {
  const t = browserCopy(asLang(lang)).hero;
  const description = `${t.headline.join("")} ${t.hook}`;
  return landingMetadata(lang, "/browser", {
    title: "turno-browser",
    description,
    openGraph: { title: "turno-browser", description },
  });
}
