import type { ReactNode } from "react";
import { rootMetadata, rootViewport } from "@/components/routes/metadata";
import { RootLayout } from "@/components/routes/root";

export const metadata = rootMetadata("en");
export const viewport = rootViewport;

export default function Layout({ children }: { children: ReactNode }) {
  return <RootLayout lang="en">{children}</RootLayout>;
}
