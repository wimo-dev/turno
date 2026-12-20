import "@/app/global.css";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { Instrument_Serif } from "next/font/google";
import type { ReactNode } from "react";
import { Motion } from "@/components/brand/motion";
import { translations } from "@/lib/layout.shared";

/* The display face of the redesign: titles, numerals and the wordmark. It has one weight. */
const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  style: ["normal", "italic"],
  display: "swap",
  variable: "--font-instrument-serif",
});

/** The root layout of one language: English lives in app/(en), Spanish in app/es. */
export function RootLayout({ lang, children }: { lang: string; children: ReactNode }) {
  // The blog scrolls smoothly (app/blog.css); the attribute tells Next to jump instantly on a
  // route change, or its scroll to the new page lands mid-animation, under the header.
  return (
    <html
      lang={lang === "es" ? "es-MX" : lang}
      className={`${GeistSans.variable} ${GeistMono.variable} ${instrumentSerif.variable}`}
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
