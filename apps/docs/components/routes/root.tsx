import "@/app/global.css";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { Motion } from "@/components/brand/motion";
import { translations } from "@/lib/layout.shared";

/*
 * The display face: titles, numerals, the wordmark and buttons. Host Grotesk 1.002, the variable
 * file of its upstream release, kept beside the cut the social cards draw with (app/og/_fonts,
 * with its OFL.txt). The site sets it at 600.
 */
const hostGrotesk = localFont({
  src: "../../app/og/_fonts/HostGrotesk-Variable.woff2",
  weight: "300 800",
  style: "normal",
  display: "swap",
  variable: "--font-host-grotesk",
});

/** The root layout of one language: English lives in app/(en), Spanish in app/es. */
export function RootLayout({ lang, children }: { lang: string; children: ReactNode }) {
  // The blog scrolls smoothly (app/blog.css); the attribute tells Next to jump instantly on a
  // route change, or its scroll to the new page lands mid-animation, under the header.
  return (
    <html
      lang={lang === "es" ? "es-MX" : lang}
      className={`${GeistSans.variable} ${GeistMono.variable} ${hostGrotesk.variable}`}
      data-scroll-behavior="smooth"
      suppressHydrationWarning
    >
      <body className="flex min-h-screen flex-col">
        <RootProvider i18n={i18nProvider(translations, lang)}>
          {children}
          <Motion />
        </RootProvider>
      </body>
    </html>
  );
}
