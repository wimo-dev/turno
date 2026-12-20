import type { Metadata } from "next";
import { landingMetadata } from "@/components/routes/metadata";
import { landingCopy } from "./copy";

/**
 * The title and description of the home page in one language, with its canonical and language
 * links. The title already names turno browser, so it skips the site's title template.
 */
export function browserMetadata(lang: string): Metadata {
  const { title, description } = landingCopy(lang).meta;
  return landingMetadata(lang, "/", {
    title: { absolute: title },
    description,
    openGraph: { title, description },
  });
}
