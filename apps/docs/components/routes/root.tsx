import "@/app/global.css";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { ReactNode } from "react";
import { translations } from "@/lib/layout.shared";

/** The root layout of one language: English lives in app/(en), Spanish in app/es. */
export function RootLayout({ lang, children }: { lang: string; children: ReactNode }) {
  // The blog scrolls smoothly (app/blog.css); the attribute tells Next to jump instantly on a
  // route change, or its scroll to the new page lands mid-animation, under the header.
  return (
    <html
      lang={lang === "es" ? "es-MX" : lang}
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      data-scroll-behavior="smooth"
      suppressHydrationWarning
    >
      <body className="flex min-h-screen flex-col">
        <RootProvider i18n={i18nProvider(translations, lang)}>{children}</RootProvider>
      </body>
    </html>
  );
}
