import type { Metadata } from "next";
import { landingMetadata } from "@/components/routes/metadata";
import { landingCopy } from "./copy";

/** The title and description of /browser in one language, with its canonical and language links. */
export function browserMetadata(lang: string): Metadata {
  const { title, description } = landingCopy(lang).meta;
  return landingMetadata(lang, "/browser", {
    title,
    description,
    openGraph: { title, description },
  });
}
