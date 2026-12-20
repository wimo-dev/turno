import type { Metadata } from "next";
import { browserMetadata } from "@/components/browser-landing/metadata";
import { BrowserLanding } from "@/components/browser-landing/page";

export const metadata: Metadata = browserMetadata("es");

export default function Page() {
  return <BrowserLanding lang="es" />;
}
