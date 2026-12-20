import { BROWSER_AGENTS, joinList } from "@/lib/browser-agents";
import { localePath } from "@/lib/layout.shared";
import { landingCopy } from "./copy";
import { fill } from "./fill";
import { Hero } from "./hero";
import { Pitch } from "./pitch";
import { Problems } from "./problems";
import { LandingShell } from "./shell";

/**
 * The turno browser landing, in the order of the Main board. Each section is its own component
 * and takes its part of copy.ts; links are made here, with the locale of the page.
 */
export function BrowserLanding({ lang }: { lang: string }) {
  const t = landingCopy(lang);
  return (
    <LandingShell>
      <Hero
        copy={t.hero}
        docsHref={localePath(lang, "/docs/browser")}
        platforms={fill(t.hero.platforms, { agents: joinList(BROWSER_AGENTS, t.hero.and) })}
      />
      <Pitch copy={t.pitch} />
      <Problems copy={t.problems} lang={lang} />
      {/* Phase 2b continues here: Measured (#measured), the layer above the driver (#compare),
          everything else in the box (#box), Watch it work, Install (#install), the closing call
          and the legal note. */}
    </LandingShell>
  );
}
