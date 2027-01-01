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
  <a href="https://github.com/wimo-dev/turno-browser/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wimo-dev/turno-browser/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/wimo-dev/turno-browser"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/wimo-dev/turno-browser/badge"></a>
</p>

<p align="center">
  <a href="https://turno.wimo.dev"><b>turno.wimo.dev</b></a> · <a href="https://turno.wimo.dev/docs/browser">Docs</a> · <a href="https://turno.wimo.dev/releases/browser">Releases</a> · <a href="https://turno.wimo.dev/blog">Blog</a> · English · <a href="README.es.md">Español</a>
</p>

<p align="center">
  <a href="https://turno.wimo.dev"><img src="docs/assets/readme/hero.webp" alt="A page where two agents work, each with its own cursor, between two side panels: one lists the agent's steps, the other says it is your turn" width="830"></a>
</p>

```sh
npm install --global turno-browser
turno-browser init
```

It runs on macOS, Linux and Windows 10 and 11 (x64). Windows support is in beta.

Your coding agent gets a real Chrome that stays signed in to your accounts, stealthy and ready out
of the box. It signs in with your passwords, codes and passkeys without showing them to the model, moves and
types like a person, clicks the captcha checkboxes you allow, and reads a page in far fewer
tokens. The click that pays stays with you until you hand it over.

> **This repository holds two tools.** This page is about **turno browser**.
> **turno CLI** (an account per project folder and one MCP gateway for your coding agents) has
> its own page: [packages/turno](packages/turno#readme) ·
> [turno-cli.wimo.dev](https://turno-cli.wimo.dev)

## What it does

turno browser is an MCP server. It drives the Chrome installed on your machine (or Brave or Edge)
with one persistent profile per identity.

<table>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/identities"><img src="docs/assets/readme/signed-in.webp" alt="Three identities, personal, work and client, each an orb in its own colors; work is signed in and holds the agent's pointer" width="400"></a>

**Signed in as you**

Each identity is a real Chrome profile that keeps its cookies. You sign in by hand once, and the agent works there afterwards. [Identities](https://turno.wimo.dev/docs/browser/identities)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/vault"><img src="docs/assets/readme/secrets.webp" alt="A filled password field with a padlock; under it, what the model gets instead: [vault: mail password]" width="400"></a>

**Your passwords stay out of the model**

The agent signs in with the passwords, one-time codes and passkeys in your vault, and results hide the values. Screenshots cover the fields that hold a password, a code, a card number or a secret. [Vault](https://turno.wimo.dev/docs/browser/vault)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/actions#human-like-input"><img src="docs/assets/readme/stealth.webp" alt="A pointer's path to a button: one curve that passes it a little and comes back; under it, key presses with uneven gaps" width="400"></a>

**Stealth**

The Chrome installed on your machine, with a pointer that travels a curve and text typed key by key. On public detector pages it failed 0 of 31 Sannysoft tests, read 0% headless on CreepJS and passed 16 of 16 on rebrowser ([how](#measured)). [Human-like input](https://turno.wimo.dev/docs/browser/actions#human-like-input)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/natural-language-and-captchas#captcha-solving"><img src="docs/assets/readme/captchas.webp" alt="Three kinds of check: a ticked checkbox with the pointer on it, a slider dragged most of the way, and a press and hold filling up" width="400"></a>

**Captchas**

With `--consent full`, the browser clicks the Turnstile or hCaptcha checkbox with Chrome's own input; add `--last-click true` and the clicks that pay stay yours. An image puzzle goes to the solver you configure, if there is one, or to you. Slides and holds have [switches of their own](#stealth-captchas-and-network). [Captcha solving](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#captcha-solving)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/actions#snapshots"><img src="docs/assets/readme/tokens.webp" alt="A page drawn as many gray lines with a few bright ones; an arrow leads to a short list of only the bright lines, each with its ref" width="400"></a>

**Fewer tokens**

A compact snapshot keeps every element the agent can act on, with its ref. The Hacker News front page goes from 12,238 tokens to 3,786, and a page that is still long comes back as a table of contents. [Snapshots](https://turno.wimo.dev/docs/browser/actions#snapshots)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/actions#actions"><img src="docs/assets/readme/speed.webp" alt="Twenty actions side by side in one capsule, with the name browser_batch under it" width="400"></a>

**Faster steps**

The wait after an action ends when the page is done with it. On our local test pages, the commit that brought this wait, with three other changes, took a click from 842 ms to 419 ms at the median. One call can run up to 20 actions. [Actions](https://turno.wimo.dev/docs/browser/actions#actions)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/live-view"><img src="docs/assets/readme/your-turn.webp" alt="A payment button of $95.50 with an amber ring: the agent's pointer stopped before it and a person's orb is on it" width="400"></a>

**You stay in charge**

The agent asks you before a click that orders, pays, sends, publishes or confirms a deletion, unless you hand that click over with `--last-click false`, or with `--consent full` and no `--last-click true`. Watch its steps in the side panel, take the controls when you want, and get the notice on your phone through your own ntfy relay. [Live view and take-over](https://turno.wimo.dev/docs/browser/live-view)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/flows"><img src="docs/assets/readme/flows.webp" alt="A flow of five steps run again: three pass, the fourth finds a different element and the run stops there; sign-in.spec.ts and results.xml below" width="400"></a>

**Repeatable**

Every session is saved as a flow, and you can teach one by doing the task once. A replay checks each step's element before it acts. `--report junit` gives your CI a report, and `--flow-export on` lets you write a flow as a Playwright test. [Flows](https://turno.wimo.dev/docs/browser/flows)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/tabs"><img src="docs/assets/readme/light.webp" alt="Eight tabs: two at work, in color, and six parked, dimmed" width="400"></a>

**Light on the machine**

Pages nobody uses are parked, then closed, and Chrome closes when no agent calls it. Low-resource mode keeps 2 pages open: a five-tab session went from about 875 MB to about 385 MB. [Tabs and lifecycle](https://turno.wimo.dev/docs/browser/tabs)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/exits-and-shapes#named-exits"><img src="docs/assets/readme/exits.webp" alt="An identity's orb with a globe and three routes out, named office, peer and cloud; the one to office is lit" width="400"></a>

**A network per identity**

Name your proxies once and give an identity a rotation over them: round-robin takes the next one each time you sign in by hand or a background server starts, and an agent keeps its exit for the whole session. Its time zone, languages and locale stay the same between sessions. [Named exits](https://turno.wimo.dev/docs/browser/exits-and-shapes#named-exits)

</td>
</tr></tbody>
</table>

It has no account, no server of its own and no telemetry.
[What leaves your machine](https://turno.wimo.dev/docs/browser/what-leaves-your-machine) lists
every way data can go out besides the sites you open, and what never leaves.

## Measured

<table>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/actions#snapshots"><img src="docs/assets/readme/stat-tokens.webp" alt="12,238 tokens down to 3,786 for one snapshot of the Hacker News front page" width="400"></a>

One snapshot of the Hacker News front page, whole and compact; tokens counted as 4 bytes each

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/actions#actions"><img src="docs/assets/readme/stat-click.webp" alt="842 ms down to 419 ms for a click at the median" width="400"></a>

One click at the median on our local test pages, headless, before and after the commit that brought the new wait and three other changes

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/tabs#what-it-saves"><img src="docs/assets/readme/stat-memory.webp" alt="About 875 MB down to about 385 MB of memory in a five-tab session" width="400"></a>

Approximate memory of Chrome with 5 tabs open, and in low-resource mode, which keeps 2 pages open

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/docs/browser/benchmarks#fingerprint-and-event-bench"><img src="docs/assets/readme/stat-detectors.webp" alt="0 of 31 Sannysoft tests failed, 16 of 16 rebrowser tests passed, 0% headless on CreepJS" width="400"></a>

0 of 31 Sannysoft tests failed, 16 of 16 rebrowser checks passed, 0% headless on CreepJS

</td>
</tr></tbody>
</table>

Each row compares the same task two ways, on the date shown. The docs say how each was measured,
with the result file where there is one.

| What | Before | After | Measured | Method |
|---|---|---|---|---|
| Chrome's memory in a five-tab session: with the defaults, then in low-resource mode, which keeps 2 pages open while the agent works | about 875 MB | about 385 MB | 2026-11-30 | [Memory](https://turno.wimo.dev/docs/browser/tabs#what-it-saves) |
| One snapshot of the Hacker News front page, whole and compact; every element the agent can act on kept its ref | 12,238 tokens | 3,786 tokens | 2026-11-25 | [Snapshots](https://turno.wimo.dev/docs/browser/actions#snapshots) |
| A click at the median on nine tasks of the local evaluation suite, before and after the commit that brought the wait that ends when the page is done; it also changed three other things | 842 ms | 419 ms | 2026-11-30 | [Wait](https://turno.wimo.dev/docs/browser/actions#actions) |
| A flow replayed on five changed versions of a form: steps run on the wrong element, before and after each step checked its element. With the check, a replay stops at a step whose element changed, so fewer steps are reached; 6 of the 39 were refused | 3 of 45 | 0 of 39 | 2026-11-30 | [Replays](https://turno.wimo.dev/docs/browser/flows#the-element-must-be-the-same-one) |

The detector pages were measured once, with a window on screen: 0 of 31 Sannysoft tests
failed, CreepJS read 0% headless, rebrowser passed 16 of 16 (Chrome 157), and the JA4 and HTTP/2
fingerprints were identical to plain Chrome's. Passing a detector page says little
about how a real site scores a visit.
[How the detector pages were measured](https://turno.wimo.dev/docs/browser/benchmarks#fingerprint-and-event-bench).

## See it work

<table>
<tr>
<td width="50%" valign="top" align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-side-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-side-panel.png" alt="The side panel in the agent's own Chrome window, showing the step the agent runs or the step it waits for you to do" width="300">
</picture>
<br>
The side panel in the agent's own window: the step it runs now, the ones before it, and an amber
card when it waits for you.
</td>
<td width="50%" valign="top" align="center">
<img src="https://turno.wimo.dev/browser-teach-review.png" alt="The side panel's review of a taught sign-in, with three choices for keeping the Username value side by side and Save flow and Discard below the steps" width="300">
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

## Works with

<p align="center">
  <a href="https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-setup"><img src="docs/assets/readme/works-with.webp" alt="Claude Code, Codex, Cursor, Copilot, Gemini and Antigravity, with Chrome, Brave and Edge" width="830"></a>
</p>

`turno-browser setup` knows Claude Code, Codex, Cursor, Copilot, Gemini and Antigravity, and
prints a generic JSON entry for other MCP clients. The browser is Google Chrome, Brave or Microsoft
Edge.

`init` asks a name for the identity, opens Chrome so you sign in by hand once, and gives the
identity to your agent. Each step is also a command of its own (`turno-browser add`, `login` and
`setup`), and with `--identity`, `--agent`, `--yes` and `--json` it runs without a question. On a
machine with no Chromium-based browser, `turno-browser install-browser` downloads Chrome for
Testing into your user cache, with no admin rights.

No Node on the machine? Each [GitHub release](https://github.com/wimo-dev/turno-browser/releases) of
turno-browser has a standalone executable for macOS (Apple silicon and Intel) and Linux (x64), with
`SHA256SUMS` and build provenance attestations; a Windows one is experimental.
[Install without Node](https://turno.wimo.dev/docs/browser/get-started#install-without-node) has
the steps. The docs start with [Get started](https://turno.wimo.dev/docs/browser/get-started).

## Everything it does

Open a group to see its features. Each one links to its page in the docs, which has the commands
and flags. `turno-browser show <id>` lists every setting of an identity and where it came from.

### Identities and sign-in

<details>
<summary>Identities · Credential vault · Passkeys · Codes by email or SMS · Session health and reputation · Cookies and storage · Session export and import · Several agents, one browser · Window and Dock color</summary>

- [Identities](https://turno.wimo.dev/docs/browser/identities): one real Chrome profile per identity, with its time zone, languages and locale fixed; you sign in once with `login`.
- [Credential vault](https://turno.wimo.dev/docs/browser/vault): a username, a password and a one-time code secret per site in the OS secret store, filled only on that site's addresses.
- [Passkeys](https://turno.wimo.dev/docs/browser/vault#passkeys): up to 8 per vault site; `browser_login` signs in with one, and no MCP tool exports one.
- [Codes by email or SMS](https://turno.wimo.dev/docs/browser/vault#codes-sent-by-email-or-sms-a-one-time-code-helper): a program of yours fetches the code and `browser_login` asks it for one; turno browser never reads a mailbox or a phone.
- [Session health and reputation](https://turno.wimo.dev/docs/browser/identities#session-health): a check that the identity is still signed in, and a log of the challenges each site showed.
- [Cookies and storage](https://turno.wimo.dev/docs/browser/vault#cookies-and-stored-tokens): read and set them, with the values that keep you signed in masked.
- [Session export and import](https://turno.wimo.dev/docs/browser/moving-a-session): a signed-in session in one file, encrypted with your passphrase (scrypt and AES-256-GCM), that expires.
- [Several agents, one browser](https://turno.wimo.dev/docs/browser/sharing): agent sessions that reach the same server (turno CLI's gateway, or `turno-browser do`) share one identity's Chrome, each in its own tabs.
- [Window and Dock color](https://turno.wimo.dev/docs/browser/identities#window-color): `set <id> --window-color on` gives the identity's window its color in Chrome and Chrome for Testing, and its Dock tile too on macOS.

</details>

### Stealth, captchas and network

<details>
<summary>Human-like input · Checkbox captchas · Slides and holds · Captcha solver · One captcha kind off · Native addon on Linux · Proxy and user agent · Named exits and rotation · Browser shape from a file · Lighter pages</summary>

- [Human-like input](https://turno.wimo.dev/docs/browser/actions#human-like-input): a pointer that travels a curve and text typed key by key, at a level that follows the page.
- [Checkbox captchas](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#the-checkbox-click-under-consent): `set <id> --consent full` lets the browser click the Turnstile or hCaptcha checkbox and the Friendly Captcha button; each click is a line in the reputation log. [Consent](https://turno.wimo.dev/docs/browser/policy#consent) also lets the agent type one-time codes, run scripts in the page's own context and make the last click, which `--last-click true` keeps yours.
- [Slides and holds](https://turno.wimo.dev/releases/browser/0-31-1#changes): `--captcha-local <kind>=on`, under the same consent, lets the browser's own pointer try the GeeTest v4 slide (on Linux, with the native addon), the DataDome slider or the PerimeterX press and hold, and click the reCAPTCHA v2 checkbox. `interstitial=on` waits out Cloudflare's full page check and never clicks it.
- [Captcha solver](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#captcha-solving): with the address and key of a service you choose, `browser_solve_captcha` answers reCAPTCHA v2, hCaptcha, Turnstile and Friendly Captcha widgets. Without one, what the browser does not answer by itself comes to you.
- [One captcha kind off](https://turno.wimo.dev/docs/browser/policy#disabled-features): `set <id> --disable captcha:<kind>` refuses that kind only. Name every feature you want off: the command writes the whole list.
- [Native addon on Linux](https://turno.wimo.dev/releases/browser/0-32-0#changes): on Linux x64 and arm64, npm installs the native package, with the addon that plans those drags and holds. The addon loads on glibc 2.35 or newer; elsewhere the TypeScript planners do that work, except for the GeeTest slide, which needs the addon. `turno-browser doctor` says which is in use.
- [Proxy and user agent](https://turno.wimo.dev/docs/browser/network#network-and-user-agent): an HTTP or SOCKS proxy per identity, with an HTTP proxy's password in the secret store; a headless Chrome gets a user agent built from the Chrome you have installed.
- [Named exits and rotation](https://turno.wimo.dev/docs/browser/exits-and-shapes#named-exits): `exits add <name>` declares a proxy once; `set <id> --egress rotation=round-robin --egress row=<name>` rotates an identity over the ones you list: a hand login or a new background server takes the next, and an agent's own server keeps its exit. `rotation=sticky` keeps one exit for `sticky-ttl` (30 minutes unless you change it), then moves on; `rotation=on-demand` keeps the exit it had. When no exit is usable the launch fails and never goes out directly.
- [Browser shape from a file](https://turno.wimo.dev/docs/browser/exits-and-shapes#shape-profiles): `set <id> --shape <file>.json` reads the user agent, window, locale and input level at every launch; `browser_probe` and `browser_shape` report what a page answered and what is in use.
- [Lighter pages](https://turno.wimo.dev/docs/browser/network#blocking-and-the-resource-cache): block trackers, images, media or fonts, and keep a resource cache per identity.

</details>

### Fewer tokens, faster steps

<details>
<summary>Compact snapshots · Compact output · <code>browser_batch</code> · Adaptive wait · Fast actions · Nearest on the page · Role prefilter · Natural language actions</summary>

- [Compact snapshots](https://turno.wimo.dev/docs/browser/actions#snapshots): every element the agent acts on and the text a reader needs; a long page comes back as a table of contents.
- [Compact output](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-mcp): `--compact-output auto` gives agents outside a terminal short plain text; JSON and MCP responses stay as they are.
- [`browser_batch`](https://turno.wimo.dev/docs/browser/actions#actions): up to 20 actions in one call, stopped at the first failure with a stable code.
- [Adaptive wait](https://turno.wimo.dev/docs/browser/actions#actions): the wait after a click, a key or typed text ends once the page has answered its requests and drawn two quiet frames ([measured](#measured)).
- [Fast actions](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-mcp): `--fast-actions on` combines the reads of a target before each action.
- [Nearest on the page](https://turno.wimo.dev/docs/browser/actions#nearest-on-the-page): with `--nearest on`, an error for an element that is no longer on the page also lists up to 3 that look like it, each with its ref.
- [Role prefilter](https://turno.wimo.dev/docs/browser/engines#driver-patches): `--role-prefilter on` makes role queries skip the elements whose names cannot match.
- [Natural language actions](https://turno.wimo.dev/docs/browser/natural-language-and-captchas#natural-language-actions): `browser_act`, `browser_extract` and `browser_observe`, answered by your client's model, an API key or a CLI you are signed in to.

</details>

### See it and steer it

<details>
<summary>Side panel · Live view and take-over · The agent cursor · The notch · Steps only you may do · The last click is yours · Notifications · Your phone, through ntfy · Change waits · Spanish interface</summary>

- [Side panel](https://turno.wimo.dev/docs/browser/live-view#the-side-panel-in-the-agents-window): the agent's steps, Pause and Hand back next to the page, from an extension with the `sidePanel` permission only.
- [Live view and take-over](https://turno.wimo.dev/docs/browser/live-view): `turno-browser live <id>` to watch from another window; when you click or type, the agent waits.
- [The agent cursor](https://turno.wimo.dev/docs/browser/agent-cursor): while someone can see the browser, Chrome highlights the element the agent acts on and shows a ripple for each of its clicks.
- [The notch](https://turno.wimo.dev/docs/browser/agent-cursor#what-you-see): `set <id> --presence visual` hangs a dark notch from the top of the page that says what each call does and whose turn it is, with a named cursor; `balanced` keeps it to a bare orb until you are needed.
- [Steps only you may do](https://turno.wimo.dev/docs/browser/live-view#when-the-agent-asks-for-you): a password, a captcha, a code or consent comes to you, and the agent never gets what you typed.
- [The last click is yours](https://turno.wimo.dev/docs/browser/live-view#the-last-click-is-yours): the agent asks you before a click that orders, pays, sends, publishes or confirms a deletion, unless you hand that click over with `--last-click false`, or with `--consent full` and no `--last-click true`. Read mode does not check.
- [Notifications](https://turno.wimo.dev/docs/browser/live-view#notifications): a system notification when the agent waits for you and when a long run ends.
- [Your phone, through ntfy](https://turno.wimo.dev/docs/browser/live-view#use-your-own-ntfy-relay): `turno-browser relay ntfy <url>` and `--relay on` send the step to your own ntfy server, with buttons to say you are at the machine, skip it or stop.
- [Change waits](https://turno.wimo.dev/docs/browser/live-view#when-the-agent-asks-for-you): `--change-waits on` ends a step of yours on the change the page reports, instead of reading the page every 150 ms; a page with open shadow roots is still read.
- [Spanish interface](https://turno.wimo.dev/docs/browser/identities#defaults): with a Spanish locale, what a person sees in the browser is in Spanish.

</details>

### Flows, tests and CI

<details>
<summary>Flows and replay · Teach mode · Expectations and CI reports · Flow suites · Flow check on save · Export to Playwright · Recordings</summary>

- [Flows and replay](https://turno.wimo.dev/docs/browser/flows): every session saved as a flow; a replay stops when a step's element no longer matches the recorded one.
- [Teach mode](https://turno.wimo.dev/docs/browser/teach-mode): do a task once and it becomes a flow, with what you typed as parameters and no password kept.
- [Expectations and CI reports](https://turno.wimo.dev/docs/browser/flows#expectations-and-ci-reports): a flow can state the text a page must show; `flows <id> --report junit` or `json` runs the flows and exits 1 if one fails.
- [Flow suites](https://turno.wimo.dev/docs/browser/flows#run-a-flow-suite): `flows run --identity <id> --only-changed` skips the flows whose inputs did not change, and `--detect-flaky` retries a failed one once.
- [Flow check on save](https://turno.wimo.dev/docs/browser/flows#check-a-flow-on-save): `--verify-flows on` checks a flow's reads and targets when it is saved and reports the missing and unverified steps.
- [Export to Playwright](https://turno.wimo.dev/docs/browser/flows#export-a-playwright-test): `flows <id> <flow> --flow-export on --playwright <file>` writes a test that reads its vault values when it runs, with a TODO where a step needs your hand.
- [Recordings](https://turno.wimo.dev/docs/browser/flows#recordings-and-traces): a screenshot after each action, paused while a page holds vault values.

</details>

### What stays private

<details>
<summary>Screenshot cover · Strict captures · Redaction, base64 included · Identity policy · Private addresses · Profile permissions · What leaves your machine</summary>

- [Screenshot cover](https://turno.wimo.dev/docs/browser/actions#screenshots-and-secret-fields): every screenshot covers the inputs that hold a password, a one-time code, a card number, a value named like a secret or a vault value.
- [Strict captures](https://turno.wimo.dev/docs/browser/actions#screenshots-and-secret-fields): `--strict-captures on` takes no screenshot or PDF of a tab a vault value or a typed secret went into while it shows that origin.
- [Redaction, base64 included](https://turno.wimo.dev/docs/browser/vault#cookies-and-stored-tokens): a vault value, a masked cookie or a sensitive field's value is also hidden from results when it appears in base64.
- [Identity policy](https://turno.wimo.dev/docs/browser/policy): the domains and features an identity allows, written only from the command line.
- [Private addresses](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-mcp): `--block-private on` refuses web requests to private, loopback and link-local addresses; `--allow-local <host:port>` lets one loopback destination through.
- [Profile permissions](https://turno.wimo.dev/docs/browser/troubleshooting/profile-permissions): `--profile-permissions on` warns about identity folders and vault files that are shared or owned by someone else.
- [What leaves your machine](https://turno.wimo.dev/docs/browser/what-leaves-your-machine): every way data can go out besides the sites you open, and what never leaves.

</details>

### Browsers, engines and memory

<details>
<summary>Chrome, Brave or Edge · Attach to your own Chrome · Read mode · Camoufox · WebKit · Tabs and lifecycle · Low-resource mode · Orphan guard</summary>

- [Chrome, Brave or Edge](https://turno.wimo.dev/docs/browser/identities#choosing-the-browser): Google Chrome unless you name another one for an identity: Brave, Edge, Chrome for Testing or Chromium.
- [Attach to your own Chrome](https://turno.wimo.dev/docs/browser/engines#attach-to-your-chrome): `--attach auto` connects to the Chrome you have open, once you turn on its remote debugging; Chrome asks you to allow each connection.
- [Read mode](https://turno.wimo.dev/docs/browser/engines#read-mode-lightpanda): Lightpanda, which you install, reads pages fast with little memory; tools that need a layout are refused.
- [Camoufox](https://turno.wimo.dev/docs/browser/engines#camoufox): a Firefox build with its own profile, which you install and keep up to date.
- [WebKit](https://turno.wimo.dev/docs/browser/engines#webkit): `--engine webkit` opens a fresh context per session for basic actions, on a WebKit build you install.
- [Tabs and lifecycle](https://turno.wimo.dev/docs/browser/tabs): at most 8 pages, parked after 5 minutes and closed after 15; Chrome closes after 15 minutes without a call.
- [Low-resource mode](https://turno.wimo.dev/docs/browser/tabs#low-resource-mode): 2 pages, parked sooner; it turns on by itself when the system reports memory pressure as Chrome starts.
- [Orphan guard](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-mcp): `--orphan-guard on` closes the Chrome it launched if the server dies, on macOS and Linux.

</details>

### From the shell, from code, from a script

<details>
<summary>From the shell · From your code · doctor, status and show · Set up by a script, removed cleanly</summary>

- [From the shell](https://turno.wimo.dev/docs/browser/actions#from-the-shell): `turno-browser do <id> open`, `snapshot`, `click`, with the same browser and rules.
- [From your code](https://turno.wimo.dev/docs/browser/library): `turno-browser/page` gives a Playwright or patchright page the compact snapshot and the adaptive wait.
- [doctor, status and show](https://turno.wimo.dev/docs/browser/identities#doctor): checks of the browsers and identities, each identity at a glance, and every setting with its source.
- [Set up by a script, removed cleanly](https://turno.wimo.dev/docs/browser/reference/cli#turno-browser-remove): `init --identity <id> --agent <agent> --yes --json` sets one up without a question, and `remove <id>` checks that nothing is left.

</details>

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

Issues labeled [good first issue](https://github.com/wimo-dev/turno-browser/labels/good%20first%20issue)
are a good start. Read [CONTRIBUTING.md](CONTRIBUTING.md), the
[Code of Conduct](CODE_OF_CONDUCT.md) and the [AI policy](AI_POLICY.md). Questions and ideas go
to [Discussions](https://github.com/wimo-dev/turno-browser/discussions) (there is an Español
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
