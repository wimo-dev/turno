import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import { CopyCode } from "@/components/docs/code-block";

const MANAGERS: [string, string][] = [
  ["npm", "npm install --global"],
  ["pnpm", "pnpm add --global"],
  ["bun", "bun add --global"],
  ["yarn", "yarn global add"],
];

const BREW: Record<string, { install: string; upgrade: string }> = {
  "turno-cli": {
    install: "brew tap wimo-dev/turno && brew trust wimo-dev/turno && brew install turno",
    upgrade: "brew update && brew upgrade turno",
  },
};

/**
 * Install tabs for a package: npm, pnpm, bun, yarn, and Homebrew when there is a formula. With
 * `upgrade`, the commands `turno upgrade` itself runs (core/version.ts in turno-cli): the package
 * at `@latest`, and `brew upgrade` for the formula. Drawn as the canvas's install block: the tabs
 * in the bar of a dark code block, the Copy button at its end (app/docs-theme.css, .d-cmd). The
 * choice of manager is shared by every block of the page and kept for the next visit.
 */
export function Install({ pkg = "turno-cli", upgrade = false }: { pkg?: string; upgrade?: boolean }) {
  const brew = BREW[pkg];
  const target = upgrade ? `${pkg}@latest` : pkg;
  const commands: [string, string][] = [
    ...MANAGERS.map(([name, command]): [string, string] => [name, `${command} ${target}`]),
    ...(brew ? [["Homebrew", upgrade ? brew.upgrade : brew.install] as [string, string]] : []),
  ];
  return (
    <Tabs
      items={commands.map(([name]) => name)}
      groupId="package-manager"
      persist
      className="d-cmd"
      label={
        <span aria-hidden className="tb-cbd">
          <i />
          <i />
          <i />
        </span>
      }
    >
      {commands.map(([name, command]) => (
        <Tab key={name} value={name}>
          <pre className="d-cmd-pre not-prose">
            <code>
              <span aria-hidden className="tb-cb-p">
                ${" "}
              </span>
              {command}
            </code>
          </pre>
          <CopyCode text={command} />
        </Tab>
      ))}
    </Tabs>
  );
}
