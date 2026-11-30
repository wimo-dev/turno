import type { ReactNode } from "react";
import { rootMetadata } from "@/components/routes/metadata";
import { RootLayout } from "@/components/routes/root";

export const metadata = rootMetadata("es");

export default function Layout({ children }: { children: ReactNode }) {
  return <RootLayout lang="es">{children}</RootLayout>;
}
