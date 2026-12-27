<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/turno-browser-logo-dark.svg">
    <img src="docs/assets/turno-browser-logo-light.svg" alt="turno browser" width="300" height="51">
  </picture>
</p>

<p align="center">
  <b>A browser your agents use with your accounts.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/turno-browser"><img alt="npm" src="https://img.shields.io/npm/v/turno-browser?color=2457F5"></a>
  <a href="https://github.com/wimo-dev/turno/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wimo-dev/turno/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/wimo-dev/turno"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/wimo-dev/turno/badge"></a>
</p>

<p align="center">
  <a href="https://turno.wimo.dev"><b>turno.wimo.dev</b></a> · <a href="https://turno.wimo.dev/docs/browser">Docs</a> · <a href="https://turno.wimo.dev/releases/browser">Releases</a> · <a href="https://turno.wimo.dev/blog">Blog</a> · English · <a href="README.es.md">Español</a>
</p>

> **This repository holds two tools.** This page is about **turno browser**.
> **turno CLI** (an account per project folder and one MCP gateway for your coding agents) has
> its own page: [packages/turno](packages/turno#readme) ·
> [turno-cli.wimo.dev](https://turno-cli.wimo.dev)

turno browser is an MCP server that lets a coding agent drive the Chrome installed on your
machine (or Brave or Edge), with one persistent profile per identity. You sign in to a site once,
by hand, and the agent works in that same signed-in browser afterwards. It signs in with your
passwords, codes and passkeys without showing them to the model, and the clicks that pay or send
stay with you.

```sh
npm install --global turno-browser
turno-browser init
```

It runs on macOS, Linux and Windows 10 and 11 (x64), and `turno-browser setup` knows Claude Code,
Codex, Cursor, Copilot, Gemini and Antigravity.
Windows support is in beta.

`init` asks a name for the identity, opens Chrome so you sign in by hand once, and gives the
identity to your agent. Each step is also a command of its own (`turno-browser add`, `login` and
`setup`), and with `--identity`, `--agent`, `--yes` and `--json` it runs without a question. On a
machine with no Chromium-based browser, `turno-browser install-browser` downloads Chrome for
Testing into your user cache, with no admin rights.

No Node on the machine? Each [GitHub release](https://github.com/wimo-dev/turno/releases) of
turno-browser has a standalone executable for macOS (Apple silicon and Intel) and Linux, with
`SHA256SUMS` and build provenance attestations; a Windows one is experimental.
[Install without Node](https://turno.wimo.dev/docs/browser/get-started#install-without-node) has
the steps. The docs start with [Get started](https://turno.wimo.dev/docs/browser/get-started).

## See it work

<table>
<tr>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-side-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-side-panel.png" alt="The side panel in the agent's own Chrome window, showing the step the agent runs or the step it waits for you to do" width="300">
</picture>
<br>
The side panel in the agent's own window: the step it runs now, the ones before it, and an amber
card when it waits for you.
</td>
<td valign="top">
<img src="https://turno.wimo.dev/browser-teach-review.png" alt="The side panel's review of a taught sign-in: the Username field (13 characters typed, asked at each run with that value as default), the Password field marked as never kept, and a click on Login, each with a name to edit and a button to remove it, then Save flow and Discard" width="300">
<br>
Teach mode's review: what you typed shows only as its length, and the password is never kept.
</td>
</tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-live-view-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-live-view-panel.png" alt="The live view: the agent's tab on a checkout form, with the agent's current step or its request to you, next to Pause and Hand back" width="900">
</picture>

The live view: the agent's tab with each action drawn in its own color, the timeline of its
steps, Pause and Hand back.

## Why

- **Your agent opens a browser that is not signed in.** Here each identity is a real Chrome
  profile that keeps its cookies: you sign in by hand once, and the agent starts where you left
  off.
- **Passwords should not pass through a model.** A vault in the OS secret store keeps passwords,
  one-time code secrets and passkeys per site. `browser_login` signs in with them, and the values
  are hidden from every result.
- **The clicks that pay or send should be yours.** A click that would place an order, pay, send,
  publish or confirm a deletion is not made: the agent asks you. A password, a captcha or a
  second factor comes to you the same way, and the agent never gets what you typed.
- **A browser left open eats the machine.** Tabs are capped, parked and closed, and Chrome closes
  when nobody is using it: with the agent that started it, or after an idle timeout when agents
  share it. Under memory pressure a low-resource mode turns on by itself.
- **Your agent works the same page out every time.** Every session is saved as a flow, and you
  can teach one by doing the task once. A replay runs the steps without working the page out, and
  each step checks that it acts on the same element it was recorded on.

It has no account, no server of its own and no telemetry.
[What leaves your machine](https://turno.wimo.dev/docs/browser/what-leaves-your-machine) lists
every way data can go out besides the sites you open, and what never leaves.

## Measured

Each number compares the same task two ways, on the date shown. The docs say how each was
measured, with the result file where there is one.

| What | Before | After | Measured | Method |
|---|---|---|---|---|
| Chrome's memory in a five-tab session, with the defaults and then in low-resource mode while the agent works | about 875 MB | about 385 MB | 2026-11-30 | [How the memory was measured](https://turno.wimo.dev/docs/browser/tabs#what-it-saves) |
| One snapshot of the Hacker News front page, whole and compact; every element the agent can act on kept its ref | 12,238 tokens | 3,786 tokens | 2026-11-25 | [How the snapshots were measured](https://turno.wimo.dev/docs/browser/actions#snapshots) |
| A click at the median on the local evaluation suite, before and after the wait that ends when the page is done | 842 ms | 419 ms | 2026-11-30 | [How the wait was measured](https://turno.wimo.dev/docs/browser/actions#actions) |
| A flow replayed on five changed versions of a form: clicks on the wrong element in 45 steps, before and after each step checked its element; a step whose element changed is refused | 3 | none | 2026-11-30 | [How the replays were measured](https://turno.wimo.dev/docs/browser/flows#the-element-must-be-the-same-one) |

## What you get

Each feature links to its page in the docs, which has the commands and flags.
`turno-browser show <id>` lists every setting of an identity and where it came from.

### Signed in, safe, light and repeatable

- [Identities](https://turno.wimo.dev/docs/browser/identities): one real Chrome profile per identity, with its time zone, languages and locale fixed; you sign in once with `login`.
- [Credential vault](https://turno.wimo.dev/docs/browser/vault): a username, a password and a one-time code secret per site in the OS secret store, filled only on that site's addresses.
- [Passkeys](https://turno.wimo.dev/docs/browser/vault#passkeys): up to 8 per vault site; `browser_login` signs in with one, and no MCP tool exports one.
- [Steps only you may do](https://turno.wimo.dev/docs/browser/live-view#when-the-agent-asks-for-you): a password, a captcha, a code or consent comes to you, and the agent never gets what you typed.
- [The last click is yours](https://turno.wimo.dev/docs/browser/live-view#the-last-click-is-yours): the agent asks you before a click that orders, pays, sends, publishes or confirms a deletion.
- [Tabs and lifecycle](https://turno.wimo.dev/docs/browser/tabs): at most 8 pages, parked after 5 minutes and closed after 15; Chrome closes after 15 minutes without a call.
- [Flows and replay](https://turno.wimo.dev/docs/browser/flows): every session saved as a flow; a replay stops when a step's element no longer matches the recorded one.
- [Teach mode](https://turno.wimo.dev/docs/browser/teach-mode): do a task once and it becomes a flow, with what you typed as parameters and no password kept.

### See it and steer it

- [Side panel](https://turno.wimo.dev/docs/browser/live-view#the-side-panel-in-the-agents-window): the agent's steps, Pause and Hand back next to the page, from an extension with the `sidePanel` permission only.
- [Live view and take-over](https://turno.wimo.dev/docs/browser/live-view): `turno-browser live <id>` to watch from another window; when you click or type, the agent waits.
- [The agent cursor](https://turno.wimo.dev/docs/browser/agent-cursor): while someone can see the browser, Chrome highlights the element the agent acts on and shows a ripple for each of its clicks.
- [Notifications](https://turno.wimo.dev/docs/browser/live-view#notifications): a system notification when the agent waits for you and when a long run ends.
- [Spanish interface](https://turno.wimo.dev/docs/browser/identities#defaults): with a Spanish locale, what a person sees in the browser is in Spanish.

### Less to read, fewer round trips

- [Compact snapshots](https://turno.wimo.dev/docs/browser/actions#snapshots): every element the agent acts on and the text a reader needs; a long page comes back as a table of contents.
- [`browser_batch`](https://turno.wimo.dev/docs/browser/actions#actions): up to 20 actions in one call, stopped at the first failure with a stable code.
- [Faster steps](https://turno.wimo.dev/docs/browser/actions#actions): the wait after a click, key press or typed text ends once the page has answered its requests and drawn two quiet frames ([measured](#measured)).
- [Natural language actions](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#natural-language-actions): `browser_act`, `browser_extract` and `browser_observe`, answered by your client's model, an API key or a CLI you are signed in to.
- [Captcha solving](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#captcha-solving): only with a solver key you configure; without one, the captcha goes to you.

### Your accounts stay yours

- [Several agents, one browser](https://turno.wimo.dev/docs/browser/sharing): agent sessions that reach the same server (turno CLI's gateway, or `turno-browser do`) share one identity's Chrome, each in its own tabs.
- [Cookies and storage](https://turno.wimo.dev/docs/browser/vault#cookies-and-stored-tokens): read and set them, with the values that keep you signed in masked.
- [Identity policy](https://turno.wimo.dev/docs/browser/policy): the domains and features an identity allows, written only from the command line.
- [Session health and reputation](https://turno.wimo.dev/docs/browser/identities#session-health): a check that the identity is still signed in, and a log of the challenges each site showed.
- [What leaves your machine](https://turno.wimo.dev/docs/browser/what-leaves-your-machine): vault credentials go only to the site they belong to.

### The browser you want

- [Chrome, Brave or Edge](https://turno.wimo.dev/docs/browser/identities#choosing-the-browser): Google Chrome unless you name Brave or Edge for an identity.
- [Attach to your own Chrome](https://turno.wimo.dev/docs/browser/engines#attach-to-your-chrome): `--attach auto` connects to the Chrome you have open; Chrome asks you to allow each connection.
- [Read mode](https://turno.wimo.dev/docs/browser/engines#read-mode-lightpanda): Lightpanda, which you install, reads pages fast with little memory; tools that need a layout are refused.
- [Camoufox](https://turno.wimo.dev/docs/browser/engines#camoufox): a Firefox build with its own profile, which you install and keep up to date.
- [Proxy and user agent](https://turno.wimo.dev/docs/browser/network#network-and-user-agent): an HTTP or SOCKS proxy per identity, with its password in the secret store.
- [Lighter pages](https://turno.wimo.dev/docs/browser/network#blocking-and-the-resource-cache): block trackers, images, media or fonts, and keep a resource cache per identity.
- [Human-like input](https://turno.wimo.dev/docs/browser/actions#human-like-input): a pointer that travels a curve and text typed key by key, at a level that follows the page.

### Move it, script it, remove it

- [Session export and import](https://turno.wimo.dev/docs/browser/moving-a-session): a signed-in session in one file, encrypted with your passphrase (scrypt and AES-256-GCM), that expires.
- [From the shell](https://turno.wimo.dev/docs/browser/actions#from-the-shell): `turno-browser do <id> open`, `snapshot`, `click`, with the same browser and rules.
- [From your code](https://turno.wimo.dev/docs/browser/library): `turno-browser/page` gives a Playwright or patchright page the compact snapshot and the adaptive wait.
- [Recordings](https://turno.wimo.dev/docs/browser/flows#recordings-and-traces): a screenshot after each action, none of a page a secret went into.
- [doctor, status and show](https://turno.wimo.dev/docs/browser/identities#doctor): checks of the browsers and identities, each identity at a glance, and every setting with its source.
- [Set up by a script, removed cleanly](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-remove): `init --identity <id> --agent <agent> --yes --json` sets one up without a question, and `remove <id>` checks that nothing is left.

## Where it sits

A driver moves the browser. turno browser is the layer above it: it decides which browser that
is, whose session it carries, which secrets reach the page and never a result, which clicks wait
for you, how long it stays open and what the model gets to see. It serves the Playwright MCP
tools and flags (`browser_navigate`, `browser_click`, `browser_snapshot` and the rest) on your own
Chrome, headed by default.
[Browser tools compared](https://turno.wimo.dev/docs/browser/alternatives) says when another tool
is the better choice.

## On its own, or with turno CLI

**On its own.** turno browser is its own package: it does not need turno CLI.
`turno-browser setup <agent>` prints the config for Claude Code, Codex, Cursor, Copilot, Gemini
or Antigravity (or a generic JSON entry), and writes nothing. The agent then runs
`turno-browser-mcp --identity <id>` when it needs the browser. From a terminal,
`turno-browser do` reaches the same browser through a background server it starts on demand:

```sh
turno-browser do work open https://example.com
turno-browser do work snapshot
turno-browser background stop work
```

**With [turno CLI](packages/turno#readme).** Its gateway runs one browser server for every
session of every agent and stops it when nobody uses it. `turno browser <command>` and
`turno identity ... browser:<id>` run the same commands and add what turno CLI has, like the
`mcp.toml` block. See the guide
[Let an agent use my signed-in browser](https://turno-cli.wimo.dev/docs/guides/signed-in-browser).

`turno-browser --help` lists every command by section, and the
[reference](https://turno.wimo.dev/docs/browser/reference/cli) has the help of each one.

## Acceptable use

Use it with your own accounts, or with accounts whose owners have authorized you to use them, on
sites whose terms allow that automated access, and at a human pace. A company or a program that
runs it for its own customers needs each customer's authorization for the accounts and
credentials it uses, and is responsible for that authorization and for each site's terms. Do not
use it to get around access controls, paywalls or rate limits, to scrape at scale, or to access
accounts without their owner's authorization. Captcha solving runs only with a solver key you
configure, and then only for accounts you are authorized to use. You are responsible for how you
use it. The software is provided "as is", without warranty (Apache License 2.0).

## This repository

| Package | What it is | npm | Read more |
|---|---|---|---|
| `turno-browser` | the browser your agents use with your accounts | [turno-browser](https://www.npmjs.com/package/turno-browser) | this page, [docs](https://turno.wimo.dev/docs/browser) |
| `turno-cli` | an account per project folder and one MCP gateway, command `turno` | [turno-cli](https://www.npmjs.com/package/turno-cli) | [README](packages/turno#readme), [docs](https://turno-cli.wimo.dev/docs) |
| `turno-core` | paths, secret store and process helpers both share | [turno-core](https://www.npmjs.com/package/turno-core) | [README](packages/core#readme) |
| `turno-fonts` | the font of turno CLI's status line icons | [turno-fonts](https://www.npmjs.com/package/turno-fonts) | [README](packages/fonts#readme) |

Each tool has its own site: [turno.wimo.dev](https://turno.wimo.dev) for turno browser and
[turno-cli.wimo.dev](https://turno-cli.wimo.dev) for turno CLI.

## Contributing

Issues labeled [good first issue](https://github.com/wimo-dev/turno/labels/good%20first%20issue)
are a good start. Read [CONTRIBUTING.md](CONTRIBUTING.md), the
[Code of Conduct](CODE_OF_CONDUCT.md) and the [AI policy](AI_POLICY.md). Questions and ideas go
to [Discussions](https://github.com/wimo-dev/turno/discussions) (there is an Español
category).

```sh
pnpm install && pnpm build
# typecheck, lint (Biome, knip), tests (sandboxed HOME), text rules, licenses
pnpm check
```

## Security

Report security issues as [SECURITY.md](SECURITY.md) says. Its
[credential vault section](SECURITY.md#the-credential-vault) has the vault's threat model.

## Not affiliated

turno is an independent open-source project. It is not affiliated with, endorsed by or
sponsored by Anthropic, OpenAI, GitHub, Google, Anysphere or any other vendor. Claude, Claude
Code, Codex, Copilot, Cursor, Gemini, Antigravity and Grok are trademarks of their owners;
turno uses the names only to say which tools it works with. turno runs the vendors' own,
unmodified command-line tools.

## License

Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). Patchright and Playwright are
Apache-2.0 and install as regular npm dependencies. The bundled fonts keep their own licenses
([packages/fonts/LICENSE.txt](packages/fonts/LICENSE.txt)); dependencies are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
