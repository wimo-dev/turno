import { BROWSER_AGENT_IDS, BROWSER_AGENTS, joinList } from "@/lib/browser-agents";
import { localePath } from "@/lib/layout.shared";
import { Box } from "./box";
import { Closing } from "./closing";
import { Compare } from "./compare";
import { landingCopy } from "./copy";
import { fill } from "./fill";
import { Hands } from "./hands";
import { Hero } from "./hero";
import { Install } from "./install";
import { Measured } from "./measured";
import { Pitch } from "./pitch";
import { Problems } from "./problems";
import { LandingShell } from "./shell";
import { Watch } from "./watch";

/**
 * The turno browser landing, top to bottom. Each section is its own component
 * and takes its part of copy.ts; links are made here, with the locale of the page.
 */
export function BrowserLanding({ lang }: { lang: string }) {
  const t = landingCopy(lang);
  const agentId = BROWSER_AGENT_IDS[0];
  const install = { ...t.install, agent: { ...t.install.agent, prompt: fill(t.install.agent.prompt, { agentId }) } };
  return (
    <LandingShell>
      <Hero
        copy={t.hero}
        docsHref={localePath(lang, "/docs/browser")}
        platforms={fill(t.hero.platforms, { agents: joinList(BROWSER_AGENTS, t.hero.and) })}
      />
      <Pitch copy={t.pitch} />
      <Hands copy={t.hands} lang={lang} />
      <Problems copy={t.problems} lang={lang} />
      <Measured copy={t.measured} lang={lang} />
      <Compare copy={t.compare} lang={lang} />
      <Box copy={t.box} lang={lang} />
      <Watch copy={t.watch} lang={lang} />
      <Install copy={install} noNodeHref={localePath(lang, t.install.noNodePath)} agents={BROWSER_AGENTS} />
      <Closing copy={t.closing} install={t.hero.install} docs={t.hero.docs} lang={lang} />
    </LandingShell>
  );
}
