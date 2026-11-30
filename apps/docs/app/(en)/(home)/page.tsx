import type { Metadata } from "next";
import { LandingPage } from "@/components/landing/landing";
import { landingMetadata } from "@/components/routes/metadata";

export const metadata: Metadata = landingMetadata("en", "/");

export default function Page() {
  return <LandingPage lang="en" />;
}
