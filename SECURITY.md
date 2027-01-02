# Security policy

## Reporting a vulnerability

Report it privately through GitHub: **Security > Report a vulnerability** on this repository
(private vulnerability reporting). That is the only channel; please do not open a public issue,
discussion or pull request for a vulnerability.

What to include: the version (`turno version`), OS, the component (CLI, gateway, status line,
accounts bridge, browser), steps to reproduce, and the impact you see. Remove tokens, Keychain
values and personal paths from logs before you send them.

What to expect:

| Step | Target |
|---|---|
| Acknowledgement | 3 working days |
| Triage and severity | 7 days |
| Fix for high and critical issues | 30 days |
| Coordinated disclosure | at most 90 days after the report, earlier once a fix ships |

Fixed issues get a GitHub security advisory and, where it applies, a CVE requested through
GitHub. Reporters are credited unless they ask not to be.

### Fixes and releases

The changeset of a security fix names the advisory and the CVE, for example "Fix token leak in
the gateway log (GHSA-xxxx-xxxx-xxxx, CVE-2026-12345)", so the release notes (each package's
`CHANGELOG.md` and the GitHub release) list every vulnerability that release fixes. A fix for
a vulnerability that is not public yet ships first and the changelog entry is completed when
the advisory is published.

**Reports written with AI tools** are welcome if you say so in the report, you have verified the
finding yourself, and the proof of concept is real. Invented or unverified findings waste the
maintainer's time; reporters who send them repeatedly are blocked.

## Supported versions

During 0.x only the latest minor release gets security fixes. Upgrade with `turno upgrade`.

## Security model

turno runs on your machine, as your user, and handles credentials of several accounts. This
is what it stores, what it trusts, and what it does not protect against.

### What turno stores

| Data | Where | Protection |
|---|---|---|
| Agent logins (one per profile) | each agent's own config dir, e.g. `~/.claude-<profile>` | written by the agent itself; turno never reads, copies or proxies them |
| MCP server secrets | macOS Keychain or Linux Secret Service (`secret-tool`), items `turno/<server>/<key>` | read at use time, passed on stdin (never in a command line), never logged |
| OAuth tokens of remote MCP servers | the same secret store, items `turno/oauth/<server>@<variant>` | never in a file or a log; refreshed by mcpd and sent only to that server's own origin |
| Master gateway token | `~/.local/state/turno/mcpd.token` | file mode 600; used by turno only, for mcpd's own endpoints; never written into an agent config |
| Per-profile gateway tokens | nowhere for Claude Code and Codex (their configs run `turno mcp headers`, which derives the token when the agent connects); `~/.local/state/turno/mcpd-tokens/<profile>.token` for Copilot CLI and Cursor CLI profiles and for agents set up by hand from `turno mcp config` | file mode 600; each one holds that profile's own token, derived from the master token |
| Browser identities | `~/.local/share/turno/browser/<identity>` | live cookies of the sites you signed into: treat as credentials. By default Chrome encrypts them with a fixed public key (`--use-mock-keychain`), so anyone who can read the folder can read them; `"keychain": "system"` in identity.json uses the OS keychain's key instead, so a copy of the folder (a backup, a synced disk) does not hand over the sessions; changing it signs the identity out, so export first and import after |
| Session exports (`turno-browser export`, or `turno browser export`) | the file you name, mode 600 (a file replaced with `--force` too) | cookies, localStorage and IndexedDB of an identity, and its settings (identity.json, which names secret store items but never holds them), encrypted with your passphrase (scrypt, AES-256-GCM); import refuses one past its expiry (default 7 days) and, before it derives a key, one whose header asks for other key derivation settings, IV or tag length than export writes; the vault only with `--with-vault`, which puts every value of the identity's vault in the file (passwords, TOTP secrets, passkeys and their sign counts), so the file and its passphrase together sign in to each of its sites, and import writes them into the target machine's secret store |
| Browser vault credentials (username, password, TOTP secret per site) | the same secret store (on Windows, DPAPI-encrypted files in `%LOCALAPPDATA%\turno\secrets`), items `turno-browser/vault/<identity>/<site>` | never in a file, a log, a tool result or a snapshot; the index `<identity>.vault.json` (mode 600) holds only site names, origins and the submit policy |
| Chrome profiles for `turno open` | `~/.local/share/turno/chrome/<profile>` | the claude.ai session of each profile |
| Installed MCP servers | `~/.local/share/turno/servers/<name>/` | folders mode 700; exact versions, no install scripts unless `--allow-scripts` |
| Usage, run records, exhausted marks, logs, caches, `mcpd-clients.json` | `~/.local/state/turno/` | folders 0700, files 0600; no secrets |
| Tool call log | `~/.local/state/turno/logs/calls.jsonl` | mode 600; tool names, profiles, agents, durations, sizes and redacted errors, never arguments or results; `call_log = false` under `[mcpd]` turns it off |
| Backups of the files turno changes | `~/.local/state/turno/backups/` | folders 0700, files 0600; they can hold literal secrets that were in those files; pruned after 30 days, keeping the newest 10 (`turno undo --prune` by hand) |
| Accounts bridge audit log | `~/.local/state/turno/audit.jsonl` (mode 600) | append-only and hash-chained; prompts, results and the policy decision of each delegated task |

On macOS, turno's Keychain items trust `/usr/bin/security`, so mcpd can read a secret when it
starts a server, in the background, without a Keychain dialog. The price: any process running
as you can read those items without a prompt too, as it could a mode 600 file. They are still
encrypted at rest and stay out of backups, dotfile repositories and config diffs. A value
longer than one `security` command line (about 4 KB, such as an OAuth record with large
tokens) is kept in several items named `<name>#part:<id>:<n>`, which the item itself points at
with their SHA-256. The Linux
Secret Service has no per-application access control, so an unlocked collection is the same.
On Windows (turno-browser), each item is a file in `%LOCALAPPDATA%\turno\secrets` encrypted
with DPAPI for the current user: only that user can decrypt it (on that machine, unless the
account has a roaming profile), any process running as that user can, and the value reaches
Windows PowerShell on stdin, never in a command line.
Machines without a secret store (most servers and containers) use `env:` references in
`mcp.toml` instead, or name a secret helper with `TURNO_SECRET_STORE=command:<absolute path>`:
a program of the person's own that then holds every item above (the vault included), gets
the item name as an argument and the value only on stdin or stdout, and is trusted as much as
the store it replaces. turno never falls back to the system store when the helper fails.

`turno mcp import` shows secrets masked and stores nothing until `--write`. With
`--move-secrets` it moves env and header secrets to the secret store; secrets in a server's
args or URL query string stay literal in `mcp.toml`, since they cannot come from the store.

turno does not intercept, store or forward model traffic, and it does not handle the OAuth
tokens of Claude, ChatGPT, GitHub or any other vendor's agent login. Each agent logs in by
itself, in its own config directory.

### The agents' terms of service

turno launches the agents' own, unmodified command line tools, and each one signs in with your
own account. turno never reads, copies, stores or forwards their login tokens and never routes
requests with them; features that would need to (for example a usage meter that calls a vendor
API with your login) are out of scope. Profiles and folder rules choose which of your own
accounts opens a folder. `fallback`, which chooses which of your accounts opens a folder while another
is marked exhausted, is off unless you set it, and it is not a way around a vendor's usage limits or
safeguards: each vendor's terms and usage policies apply to every account you use, and
following them is up to you.

### The gateway (`mcpd`)

- Listens on `127.0.0.1` only, never on a public interface, and only on `mcpd.port`. If
  another process holds that port, mcpd does not move: started by hand it stops and names the
  process; as a service it names it once in its log and tries again every 30 seconds, sending
  that process nothing. `turno doctor`, the status line (`mcpd port taken`) and the agents'
  `turno mcp headers` say which process holds it.
- Requires a bearer token on every request. Each profile has its own token, and the token
  decides the profile, so which servers (`profiles`) and tools (`tools` allow and deny) a
  session reaches. The master token opens only mcpd's own endpoints (`/status`, `/refresh`,
  `POST /login/<server>`, `POST /logout/<server>`) and is refused for MCP sessions. `turno mcp token rotate` replaces
  it and so invalidates every profile token. mcpd does not pass any token it receives on to
  the MCP servers behind it (each server gets its own secrets from the secret store).
- Rejects any request that carries an `Origin` header or a `Host` other than `127.0.0.1`,
  `localhost` or `[::1]`, so it refuses requests from web pages (cross-site requests and DNS
  rebinding), and request bodies over `mcpd.max_request_body` (32 MiB by default).
- Before turno sends mcpd a token (`turno doctor`, `turno status`, `turno mcp daemon status`,
  `refresh`, `logout`, `call`, `turno browser do`), it checks that the process on the port runs
  as your user and answers a challenge (`GET /hello` with a random nonce, answered with an HMAC
  under the master token) that only your mcpd can answer, on the same connection that then
  carries the token; otherwise it sends nothing and says which process holds the port.
- Agents get their profile token from that same check. Claude Code (`headersHelper`) and Codex
  (`http_headers_helper`) run `turno mcp headers <profile>` for each gateway server they connect
  to, through the `turno-mcp-headers` script in turno's bin folder. It prints the token and the
  session headers only once the process on the port has proved it is your mcpd; otherwise it
  prints nothing, says why on stderr and exits 5. The token is not in those agents' config
  files. The launchers of Copilot CLI and Cursor CLI, which have no such helper, run the same
  check when they start and export `TURNO_MCPD_TOKEN` only when it passes, and say why once
  when it does not.
- When the check fails the agent gets no token. Claude Code, Copilot CLI and Cursor CLI may
  still connect without it, so a process that is not mcpd can answer as the gateway's servers;
  `turno doctor` and the status line (`mcpd port taken`) show it. Codex does not connect. The
  check runs when the agent connects (Codex keeps the headers for the connection, Copilot and
  Cursor the token for the session), so a process that takes the port later, after mcpd
  stopped, is not caught until the next connection or launch. Agents set up by hand from
  `turno mcp config` connect to the port with no check.
- Refuses connections from other users' processes, before reading any token, when the system
  reports which user a connection comes from: `/proc/net/tcp` on Linux (a connection it does not
  list is refused); `netstat` and `ps` on macOS, or `lsof` for your own processes when `netstat`
  does not list the connection. Connections from root (uid 0) are let in. A connection whose user
  cannot be told is let in and logged. mcpd tests this with a connection to itself when it
  starts; when the test fails (or on systems without user ids) it relies on the tokens alone, and
  `turno doctor` and `turno mcp daemon status --json` (`peerCheck`) show which way it runs.
- A session id is bound to the profile and server that opened it: after a restart, only the
  same profile can resume a session under its old id.
- Runs MCP servers as your user, with the commands you put in `mcp.toml`. A server you add is
  code you trust; the gateway does not sandbox it.
- Is the OAuth client of `auth = "oauth"` remote servers: it logs in once per account with
  PKCE, refuses authorization servers without S256 and answers whose issuer or state does not
  match, and never presents a token to another server.
- Folder server sets (`mcp`, `mcp_deny` in `config.toml`) hide servers from sessions in a
  folder; they are a convenience, not a boundary: a session whose folder mcpd cannot learn
  sees every server.

### The accounts bridge

A delegated task runs headless in the profile that owns the account. A read gets only the
account's `read_tools`, and Claude Code refuses every other tool. An account without
`read_tools`, and by default every call to a mail or messaging account, asks for your
confirmation in the client, as writes do. The run loads no settings files, starts in turno's
own empty folder with a minimal environment, and gets only the account's MCP servers when
they go through the gateway. Every call, with the decision (policy, confirmation, allowed
tools), is written to the audit log (`turno identity log`). Details:
[docs/accounts.md](docs/accounts.md).

### The browser package

`turno-browser-mcp` serves over stdio, through mcpd. It refuses `--port` or `--host` together with
`--identity`, which would serve a signed-in browser over HTTP, unless you pass
`--allow-http-identity`; it then listens on 127.0.0.1 only.

### The credential vault

`turno browser vault add <identity> <site>` stores a username, a password and optionally a
TOTP secret and extra fields (a PIN, an account code: `--field <name>`; a profile to choose:
`--field <name>:choice`) for one site of one browser
identity, and the `browser_login` tool fills them into
that site's sign-in form. The
values come from a prompt (hidden for the password and the TOTP secret) or stdin, go straight
to the secret store, and are read back only inside `turno-browser-mcp`. None is ever a command
argument, which any user of the machine can read in the process list; the old `--username
<name>` still works for scripts, with a warning. The model names the site; it never sends or
receives a value.

What it guards against:

- **Leaking into the conversation.** The server reads the identity's vault as it starts, and
  again when `vault add` or `vault rm` change it, and each username, password, extra field and
  passkey key joins a redactor that every result and error of that server passes through, before
  any call returns. So a snapshot of the filled form, a page that shows the username of a
  session kept from before, a network request body, a console message or an error shows
  `[vault: <site> ...]` instead. It matches a value of up to 64 characters (fewer when most are
  symbols) character by character, and each character other than a letter or a digit in any of
  its forms, mixed as a browser or a server mixes them: as typed, percent-escaped in either case
  and encoded twice, `+` for a space, JSON and `util.inspect` escapes (nested in a second JSON
  string too) and HTML entities (named, decimal, hex). So a value a site repeats in its own
  address under a parameter named for something else (`?ref=...`) shows the mark there too, also
  when the page writes it unencoded and the browser escapes only some of its characters. Inside a
  value the URL mask hides whole (a URL encoded in `?next=`, or a longer token), it shows that
  value's `[masked:...]` mark instead. A password, a secret extra field, a passkey key or a one-time
  code is hidden anywhere, inside other text too; a username or a `choice` field only where it
  stands as a whole word, in any case, so the username `admin` does not break "administrator"; an
  escape right before it (`%2F` in `?next=%2Fusers%2Fadmin`, `\n` in a JSON string) counts as a
  boundary. A value shorter than 4 characters (UTF-16 code units) is never hidden, so `vault add`
  refuses a shorter secret field. One-time codes stay redacted for 10 minutes. When the secret
  store cannot be read (a locked keychain, a failing helper), the server says so on stderr and in a
  `Vault` note on every result until a later read succeeds, since those results may show a value.
- **Leaking into files.** The same redactor covers what the server writes: the snapshots,
  console logs and saved bodies in `.playwright-mcp`, flows, and its stderr (the background
  server's `server.log`), a fatal error that ends the server included. The server redacts its
  stderr a whole line at a time. A line longer than 65,536 characters (UTF-16 code units) is
  written in parts. The server writes a partial line after 250 ms without a write, when the stream
  ends, when a redactor stops, and when the process exits. Each part is redacted on its own.
  Screenshots, PDFs, videos and traces are images or archives it cannot redact (a screenshot
  covers some fields, below). `browser_login` refuses to run while a trace, video or session log is
  recorded. Files written before the server knew a value (by an
  older version, or before the site was added to the vault) are cleaned with
  `turno browser scrub <identity>`, which replaces the values in the identity's state folder and
  flows, and in any folder given with `--dir`.
- **Being spent on the wrong site.** Each site is stored with the origins given by `--url`
  (https only; http only on localhost). `browser_login` refuses unless the current page is on
  one of them, and fills only frames of those origins, so a page that tricks the model into
  calling it gets nothing.
- **Being read back by script.** On a page `browser_login` filled, `browser_evaluate`,
  `browser_evaluate_page` and `browser_run_code_unsafe` are refused until the page loads another
  document (an in-page anchor or the history API keeps it held), and so are they on any tab of that
  browser with a frame of the same security origin as any frame of the filled page (`self.origin`,
  so an about:blank popup counts with its opener's), which could reach the filled frame
  (`window.opener`, a named window). When any frame of the filled page does not report origin
  isolation (its site opts out with `Origin-Agent-Cluster: ?0`, or the browser does not report it),
  a page of the same site counts as well; the site is the host's last two labels (the last one under
  a special-use name such as `localhost`), which is wider than the registrable domain. When an
  origin cannot be read, the call is refused too, saying so. A filled document empties the fields
  that were filled as it is hidden or unloaded (whatever their type by then, in an open shadow root
  or in no form), so going back to it restores no value, and a filled document that comes back from
  the back/forward cache holds the page again. A script's result, or its error, is withheld when the
  page, or a tab near it, comes to hold filled values while the script runs; a result that comes
  back after the filled document is gone (the form was sent and the page left) is not withheld. A
  dialog that opens on a page that holds filled values, or, in the same browser context as one, on
  its popups and openers at any depth, or on a page with a frame of the origin of any frame of the
  filled page (or of its site, as above), shows no message: it is withheld as the dialog opens, in
  every result that would show it. An about:blank or srcdoc frame counts with its own origin, read
  as it loads, and as reaching the filled page until that read is done. A dialog on a page of
  another origin and site keeps its message, a sibling popup included. `browser_run_code_unsafe`,
  which runs code in the server process, is refused for any identity that has vault credentials.
  `browser_login` also refuses to fill a page that code the agent ran may still reach, and so does a
  flow that types a value from the secret store: a page of an origin where a script tool
  (`browser_evaluate`, `browser_evaluate_page`, `browser_run_code_unsafe`) ran, in a batch or a
  replay too, counted by the frame's own security origin so an about:blank window counts with its
  opener's; any page while a route the agent added with `browser_route` is active, and afterwards a
  page of an origin that loaded something while it was, in any browser context; and every page once
  `browser_run_code_unsafe` ran, since init scripts and routes added from there cannot be listed.
  Once `browser_run_code_unsafe` ran, `browser_request_human` starts no step either (the refusal
  says to restart the server or use another identity), and `browser_run_code_unsafe` does not run
  while a step is open. This holds while the server runs, whatever the agent closes or reloads,
  attach mode included, since such code can outlive its page. Something a script left installed for
  a site, such as a service worker, can also stay active after the browser restarts, so an identity
  whose Chrome runs on its own profile keeps the origins it refuses for a script or a route in its
  state folder, and its later servers refuse them too. `turno-browser clear-site <id>` lists them,
  and `turno-browser clear-site <id> <origin>`, with the identity's servers stopped, clears that
  origin's site storage (service workers, Cache Storage, IndexedDB, local storage, file systems and
  the rest) and removes the mark, so `browser_login` fills there again. Its cookies stay, so a
  sign-in kept in them stays, and so do its HTTP cache and the names of its storage buckets,
  emptied. Only http(s) origins are kept. What makes every page count (`browser_run_code_unsafe`, or
  an origin that could not be read) is not kept. A tool's file arguments (`filename`, `paths`) never
  reach inside turno's own folders, with or without a policy. An identity in attach mode, read mode
  or on Camoufox keeps no origin; in attach mode the person also closes the site's tabs or restarts
  Chrome before signing in again. A frame that does not answer counts with its URL's origin; one
  with no URL of its own that does not answer while a script runs counts as every origin. The
  refusal says what to do; nothing is filled in its place. While `browser_login` fills, a flow's
  `browser_login` step included, the script tools are refused on every page, and `browser_login`
  fills no page while a script tool call is still running. A script tool runs on the page it was
  checked on, never on a tab that becomes the current one meanwhile: when the tool takes that page,
  it is refused if the page closed or showed another document since the check, and a script's result
  is still withheld afterwards if the page came to hold filled values. A page that becomes the
  current tab, or shows another document, while a script tool call runs counts as one it ran on,
  until the call returns or is answered. When a call is answered before its script returns (it ran
  over its time limit, or it was cancelled), `browser_login` names the tab the script still runs in:
  navigating or closing that tab ends it. `browser_navigate`, `browser_tabs` and the steps of a
  batch or a replay refuse, with or without a policy, a `url` argument that runs code in a page's
  origin: a `javascript:` or `vbscript:` URL, and any `blob:` URL. A `data:` URL that shows a
  document opens without a policy, since its origin is opaque and it reaches no other page. Under a
  policy that turns `evaluate` off it is refused, as a page the agent writes, scripts included; a
  `data:` URL then opens only with no media type or as plain text, CSV, JSON, PDF, audio, video, or
  a PNG, JPEG, GIF, WebP, AVIF, BMP or icon image. A password goes only into
  `<input type="password">`, a username and a code only into text inputs, also when the model names
  the field.
- **Being reached by a route.** `browser_route` adds no route with a body of its own (a non-empty
  `body`) where a value went in. A value went in where `browser_login` filled it, where a flow typed
  a value from the secret store, where the person typed a password or code in a
  `browser_request_human` step and the tab still shows that document when the step ends, and, only
  while recording or with the live view on, where `browser_type` or `browser_fill_form` typed into a
  password field or typed a value from the vault. While a page shows such a document, or while a
  person step is open, a route with a body of its own is refused whatever its pattern, since it can
  answer any request that page makes; only a pattern that can match no http(s) address (such as
  `*.js`) is added. For the rest of the server's life it is refused when its pattern can match an
  address of a site a value went into (the same scheme and site, any subdomain or port; the site is
  the host's last two labels, its last label under a special-use name such as `localhost` or
  `.test`, or the whole address for an IP, so a name under `co.uk` counts as all of `co.uk`), in any
  browser context. The pattern is matched as Playwright matches a route's glob, so `**/*` and `**`
  count, and one that cannot be read that way counts as matching everything. The same holds for a
  route asked for in a batch or a replay. A route with a `status` alone, which answers with an empty
  body, and one that only changes request headers, which passes the request on to the site, are
  added as before. The other way round, `browser_login` fills no page while a route the agent added
  is active, and `browser_request_human` starts no step while a route with a body of its own that
  can match an http(s) address is active; each refusal names the patterns to remove with
  `browser_unroute`. `browser_request_human` does not refuse a page of an origin where a script of
  the agent ran, or that loaded something while a route of the agent was active, counted as
  `browser_login` counts it (an about:blank window with the page that opened it, a browser context
  watched only after a route was active, and every page once an origin could not be read or while a
  script of the agent still runs). The step says so instead: to the person in the live view and to
  the agent in the result, both drawn by turno, and on the page's banner while the page shows it.
  The notice follows the page the step opens on, read again once the calls that started before the
  step have ended, so a script that ran there before the step held the browser counts. To avoid
  that, use another identity, or restart the server before a person step on such an origin; an
  origin the identity keeps on disk (above) still counts after a restart, until
  `turno-browser clear-site` clears it.
- **Field values in snapshots.** Page snapshots, including those saved to the workspace,
  show `[sensitive field]` for values of any length in password, one-time code and card fields
  (including any `cc-*` autocomplete) and in fields with names or IDs like `pin`, `cvc` or
  `apiToken`. Password and one-time code values also join the redactor, whoever typed them.
  The host refuses the agent's `browser_type`, `browser_fill_form` and text key presses in
  password fields and, by default, in one-time code fields. The person types the value or
  `browser_login` fills it from the vault. `browser_act` refuses `browser_type` and
  `browser_fill_form` calls that would enter text in a password, one-time code or card field
  or a field named like a secret. When one of those fields has focus, it also refuses
  `browser_press_key` calls that type or paste text, copy or cut.
- **Credentials in network output.** `browser_network_requests` and `browser_network_request`
  show `[redacted]` for `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`
  values and for query, form and JSON fields named like a token, code, session, key, secret
  or password, in their results and in the files they save.
- **Session cookies and stored tokens.** The storage tools (cookies, localStorage,
  sessionStorage, the storage state file) are listed by default. After every browser call the
  server reads the browser's cookies and the current page's web storage. A value is masked when
  its cookie is HttpOnly, its name reads like a credential (`session`, `sid`, `token`, `auth`,
  `csrf`, `login`), or it holds a random-looking run of 64 bits or more: it reads `[masked]` in
  the storage tools and, when it looks random, in every other result and written file too
  (`document.cookie` through `browser_evaluate`, a response body, a console message, a
  snapshot, the act model's prompt). Names, domains, paths, expiry and flags stay. A mask the
  agent writes back keeps the value it stands for, in the same cookie or item only.
- **Being recorded.** `browser_login` refuses to run while the server saves the session
  (Playwright's own `--save-session` option) or its config records video or a HAR file
  (`browser.contextOptions.recordVideo`, `browser.contextOptions.recordHar`), and while a
  devtools trace, video or action recording runs or is starting; it checks again once the page
  is held, before it fills anything. `browser_start_tracing`, `browser_start_video` and
  `browser_start_recording` are refused while `browser_login` or a person step holds the page:
  start one before `browser_login`, or once the page has moved on to another document and the
  step has ended. `browser_request_human` starts no step while a devtools recording runs: stop it
  first. An identity's own recordings stop around it (see below).
- **Being submitted without a visible step, when you want one.** By default the tool fills
  and then submits the form (Enter in the last filled field), and its result says it did.
  `turno browser vault submit <identity> confirm` makes it only fill, so the model clicks the
  sign-in button as a separate tool call; an identity policy with `"autoSubmit": false` does
  the same, wins over the vault's setting and refuses `vault submit <identity> auto`.

What it does not guard against:

- A screenshot shows what the page shows, except the fields it covers. Every screenshot the
  server takes through Playwright's page and locator screenshots (`browser_take_screenshot`, of
  the page or of one element, the screenshot of `browser_save_page`, and a recording's screenshot
  of a page with something to cover) covers each input, text area and select that holds a
  password, a one-time code, a card number (by its field's name or autocomplete, or by its digits:
  13 to 19 that pass the Luhn check, alone or among other words), a value named like a secret, or
  a value the redactor hides (4 characters or more), such as the vault's username, a button's
  label included. A list select (multiple, or a size over 1) is read by every option it lists,
  selected or not, and a drop-down by its choice, each option by its label and its text. Just before
  the shot, each frame's fields and their boxes are read from the frame's isolated world; the
  image is then taken as asked, and the boxes are painted over its pixels in the server's process
  before it is returned or written. Nothing is added to the page. A child frame whose fields
  cannot be read within 2 s has its whole area covered; a page whose main frame cannot be read
  gets no screenshot, and a frame with over 1,000 filled fields has every filled field covered.
  A child frame with over 20,000 filled fields is covered whole, and so is the whole image when
  the main frame has that many. A child frame of a page that rotates, scales or skews a frame is
  covered whole; only a frame moved by a translation has its fields covered one by one. When a
  frame inside such a frame has something to cover, the outermost frame that cannot be placed is
  the one covered whole. A paint effect the server cannot place, on a field to cover or on an
  element around it in its frame (a reflection, a filter, a mask, a text shadow, or a move other
  than a translation), can draw the value outside the field's box: that frame is covered whole,
  and the whole image when it is the main frame. The elements around a field are followed as
  they are drawn, through slots and shadow hosts. A page zoomed in (pinch zoom, which the boxes
  read do not show) with something to cover is covered whole. The result says which frames were
  covered whole and why.
  `browser_take_screenshot` and `browser_save_page` say how many fields the image covers; a
  recording's index does not. Turn it off with `--capture-cover off` or
  `TURNO_BROWSER_CAPTURE_COVER=off`: screenshots then show those fields as the page does, the
  server says so on stderr as it starts, and doctor warns about it.
  Not covered: a value the page shows anywhere else (a paragraph, an editable element, a canvas,
  a closed shadow root), a field that appears, moves or is filled between the read and the shot,
  an option a drop-down shows only while open, a PDF, a video, a trace, the live
  view's screencast, and captures taken by arbitrary code (`browser_run_code_unsafe` through an
  element handle's screenshot or a DevTools session).
  With `--strict-captures on`, a tab a vault value or a typed secret went into takes no
  screenshot or PDF, and a recording takes no screenshot of it, until its main frame navigates to
  another origin (another port counts); a blank page is held to the origin it inherited, and a
  navigation whose origin cannot be told from its URL (a blank page, a `data:` URL, a fragment)
  keeps the hold.
- The page itself, once filled, can do anything with the values: that is the site you chose
  to sign into.
- Redaction matches text. Every registered value of 4 UTF-16 code units or more is also caught
  in base64, in the standard and the URL-safe alphabet, with or without padding, wherever it
  starts inside a longer encoded text (as an `Authorization: Basic` header holds a password),
  from its UTF-8 bytes and, for a value of Latin-1 characters, its Latin-1 bytes (as `btoa`
  writes it). After every other form is hidden, each run of base64 characters (with its padding)
  that holds a value's base64 is replaced whole by the value's mark, in URLs too (by `[*]` when
  that mark would show a registered value in any form, base64 included, as a label that is also
  a masked value would): the other bytes encoded in that run are hidden with it, and what is left
  shows neither the value's bits nor its length. Marks are read like any other text, whether this
  redaction wrote them or a page sent the same text: a mark or a label that holds a value's base64
  has that run hidden too. The one exception is a URL value's mark the URL mask gave
  (`[masked:<id>]`, its id random), left as it is so the URL can be put back; text that only looks
  like one is read like any other. A username is read with its outer spaces removed: as text in
  any case, but in base64 only from the bytes it was stored with. Three limits: a run that another
  value's own text (a masked value, a sensitive field) was already hidden inside is read in the
  pieces around that mark, so the value is caught there only where its base64 still stands whole
  in one piece; a value whose base64 a URL path splits at a `/`, one side of which the URL mask
  hides, is caught only if the other side still holds it whole; and a mark the base64 pass writes
  is checked on its own, not together with the text next to it, so a registered value that only
  forms where that mark meets its neighbors (a mark ending in `password]` before a `!`, with
  `password]!` masked) is not hidden. A value the page transforms some other way
  (hashing, splitting, hex, base64 broken across lines or of an already encoded form, or escaping its
  letters and digits, which no encoder does, as `&#97;`) before it reaches a result is not
  caught; it is a guard against accidents and an honest model, not against a model or a page set
  on extracting a secret. The mixed forms have limits too: a value that holds, as typed, the
  escape of another character (`%25`, `\\`, `&amp;`, `&#39;`) is caught as typed or encoded
  whole, not partly escaped. A value longer than 64 characters (or with no letter or digit), a
  masked cookie or storage value, and the value of a page's sensitive field (the site can fill
  those) are caught only in their whole-value forms: as typed, `encodeURIComponent` (escapes in
  either case, `+` for a space, and encoded twice), form encoding, a JSON string,
  `util.inspect`, HTML-escaped as `&amp;`, `&lt;`, `&gt;`, `&quot;` and `&#39;`, and base64 as
  above. In the per-character search, named HTML entities other than `&amp;`, `&lt;`, `&gt;`,
  `&quot;` and `&apos;` are not read; `util.inspect` cuts a string after 10,000 characters, and
  a value cut there is not caught; and a `\` in an address path, which the browser turns into
  `/`, is a change, not an escape.
- Anything running as your user can ask the secret store for the items, as it can for every
  other secret turno keeps (see out of scope).
- Emptying the filled fields runs in the page: a script of the page, or one an agent put there
  before the fill, can stop it or copy the values elsewhere first. Then the hold is what stands
  between the agent's scripts and the values (the refusal, and the result withheld when the
  page comes to hold them during a call), and only while the filled document lasts. When such a
  page is not kept in the back/forward cache (it opened a window, or the browser dropped the
  entry, which can happen under memory pressure), going back loads a new document that is not
  held, and the browser may restore into it the text fields that were filled, such as the
  username or a secret extra field in a tel input, like a PIN (not a password). Each filled field
  other than a password gets `autocomplete="off"` when it is filled, which keeps the browser from
  restoring it; that is partial hardening, since a script in the page can change the attribute
  back, and the page can see the attribute change. The field also keeps its own autocomplete
  value in a `data-saved-autocomplete` attribute, which the page can read and which stays after
  the call. `browser_login` treats that label the same as the page's own autocomplete, on any
  input that carries it and not only on the fields the current sign-in marked, so a later call
  on the same page finds a field an earlier call marked; teach mode and flow tests read the
  same selectors. A password typed by a person in a step is guarded the same way, by the hold.
- A script (`browser_evaluate`, `browser_evaluate_page`, `browser_run_code_unsafe`) can
  transform a cookie or token before returning it, a screenshot shows what the page shows
  outside the fields it covers, and
  a trace the agent starts with the devtools capability saves the network traffic, cookie
  headers included, to the workspace.
  An identity policy can turn `storage`, `evaluate` and `run_code` off.
- An agent that runs scripts. What protects the vault's values from an agent that runs scripts in
  the browser is an identity policy that turns the script tools off (`evaluate`, which covers
  `browser_evaluate` and `browser_evaluate_page`, and `run_code`), together with the refusal of
  URLs that run code. The refusal of `browser_login` on a page where the agent ran code is a
  second defense on top of the policy, not a replacement for it. It knows only what this
  identity's servers saw: an identity keeps the origins where a script of the agent ran across
  restarts, but not what made every page count, nor what happened in a profile before this version
  or outside turno. A site that runs what it reads from its own storage, which the storage tools
  can write, is the site's own behavior and is not covered.

#### Passkeys

A vault site can hold passkeys (ECDSA P-256 keys, in the same secret store item), and
`browser_login` signs in with one through Chrome's virtual authenticator, a DevTools protocol
feature, on the current tab for one ceremony.

What it gains:

- **Phishing resistance.** Chrome signs only for the relying party ID a passkey was made for, so
  a page that leads the model elsewhere cannot use it, where a password filled on the wrong
  page is lost. No one-time code shows on screen either.
- **Scope.** The authenticator is added only to a tab on one of the site's origins that the
  policy allows, holds only the passkeys whose relying party covers that page, and answers one
  assertion: after it, Chrome stops simulating the user's presence, so a second request gets no
  answer. It is removed when the ceremony settles, when the tab starts to leave the site's
  origins (removal is the first thing asked of Chrome then, but the event arrives
  asynchronously, so it can come after the next page has started), when the tab closes, after
  60 seconds, and with the server (Chrome drops it when the DevTools session ends). On every
  other tab, and on that one afterwards, the person's own passkeys answer as before. One
  ceremony per identity and site runs at a time, so two tabs never present the same sign count.
- **Sign counts outside the secret store.** What a sign-in changes (the sign count, when a
  passkey was last used, the site revoking it, the user name it sends) is written to the vault
  index (mode 600, written to a temporary file and renamed), never to the secret store item, so
  a failed write cannot lose the password or the keys.

What it costs:

- **User verification without a person.** The authenticator tells the site the user was
  verified, as a fingerprint or a PIN would, with nobody there. Whoever controls the machine and
  its secret store signs in, as with a password and TOTP. A policy with
  `"passkey": { "userVerification": "person" }` turns the method off (`browser_login` signs in
  with the password), and `"disabled": ["passkey"]` removes it.
- **Key material in memory.** The private key is in the secret store, in the server's memory
  while it signs in, and in Chrome's memory during the ceremony only. It joins the redactor as a
  vault value, and `browser_login` refuses to run while traces, sessions or video are recorded,
  as for a password; a devtools trace, video or action recording cannot start while a ceremony
  runs. Playwright's protocol debug log (`DEBUG=pw:protocol` or `pw:channel`) would print it, so
  the passkey method is refused while `DEBUG` turns either on.
- **Frames of the tab.** Chrome applies a tab's authenticator to every frame inside it, not
  only to the site's origins. A frame of another site cannot use the stored passkeys (they are
  bound to their relying party). A frame on another host that the relying party ID covers (a
  sibling subdomain under it, outside the site's origins) can, when the page embeds it with
  `allow="publickey-credentials-get"`: until the first assertion, its request is answered with
  no person present, like the site's own. Only one assertion is answered per ceremony. While
  the ceremony lasts, any frame's own passkey request reaches the authenticator instead of the
  person, and a credential a page creates then is deleted at once.
- **Registration.** `browser_passkey_register` lets the agent add a passkey to an account it
  is signed in to: whoever drives the agent can then sign in with it from this machine, as with
  a password it already holds. Each passkey records its label (`turno <identity>@<machine>`),
  machine and date, and `vault passkey list` shows them, so the person can revoke one on the
  site; `"passkey": { "register": "person" }` limits registration to `vault passkey add`. While
  the authenticator registers, the page's request is narrowed to ES256, the only key Chrome can
  load back.
- **Imports.** `vault passkey import` reads an export once and keeps no copy: an unencrypted
  one, or Bitwarden's password-protected export, whose password comes from a hidden prompt or
  the first line of stdin, never a flag. The file holds private keys until the person deletes
  it, which the command reminds them to do.
- **Exports.** `vault passkey export` and `export --with-vault` are commands for a person: no
  MCP tool exports a passkey, and a policy with `"disabled": ["passkey"]` refuses both (the
  session export leaves the passkeys out). The Bitwarden export is password-protected
  (PBKDF2-SHA256, AES-256-CBC with HMAC-SHA256, as Bitwarden writes it), with the password
  asked twice on a terminal or read from stdin; KeePassXC's `.passkey` format has no encryption,
  so it needs `--plaintext` or a yes on the terminal. Files are written with mode 600 (Windows
  has no file modes) and never over an existing file, and the command prints only paths and
  labels. Both commands refuse to run when a coding agent's session variable is set, whatever
  `--password-stdin`, `--plaintext` or `TURNO_NO_INPUT` say, and the refusal names no flag. That
  is a guard against an agent that follows instructions, not a sandbox: a process that runs as
  you and clears those variables, or a terminal the agent drives, is not stopped by it. Whoever holds the file
  (and its password, for Bitwarden or a session export) can sign in with the passkeys in it.
  After an export both copies sign in, and some sites watch the sign count and may flag a clone
  when the two copies diverge, so exporting to move a passkey, then removing it from the vault,
  is better than keeping both.
- **What sites see.** The authenticator gives `none` attestation and a zero AAGUID, like many
  passkey providers; a site that requires attestation of a specific authenticator refuses it.
  The backup flags are false.

### Recordings and flows

`browser_record` saves a flow (the agent's tool calls and the elements they targeted) when the
agent asks. identity.json `record` saves every session of an identity as a flow and a screenshot
per action, both on by default (`--record-flows false` and `--record-screenshots false` turn them
off), and as a Playwright trace only with `--record-traces true`: traces are not recorded by
default. Flows are files of mode 600 under `~/.local/share/turno/browser/flows/`;
traces and screenshots are under the identity's state folder, capped in size.

- A flow keeps typed text as parameters. A sensitive parameter keeps no value: a password,
  one-time code or card field, a field named like `password`, `otp`, `pin` or `token`, a vault
  value typed by hand, or a name the agent marks sensitive. A file holding a value for one is
  refused on write and on read. A vault sign-in is kept as `browser_login` with the site name.
  At replay a sensitive value is given again, or read from the secret store as
  `keychain:<item>`; it then joins the redactor.
- With flows recorded, the identity keeps an action cache (`action-cache/<id>.json`, mode 600):
  the role, accessible name, label and landmark of each element an action worked on, by page and
  selector, never a value typed into it. Text the redactor knows (a vault value the page shows)
  is stored as its mark, and a locator that holds such a value is kept neither there nor in a
  flow.
- Before a vault fill, a value typed into a secret field, or a sensitive parameter at replay,
  the trace is stopped and saved; it starts again only after every page holding the value has
  navigated, and no screenshot is taken of such a page. Each saved trace is then searched for
  those values (also encoded) and deleted if one is found. There is no video.
- A trace holds what the pages showed, their network traffic and their cookies: treat the
  recordings folder like the profile itself. Traces and screenshots are not taken in attach
  mode (they could show your own tabs) or in read mode.

### Releases and how to verify them

Every package is built and published by CI (`.github/workflows/release.yml`), never from a
laptop, with npm trusted publishing: there is no long-lived npm token. One job runs the tests
and packs the tarballs; a separate job, in a protected environment that a maintainer approves,
attests and publishes those same tarballs without checking out the repository, installing
anything or using a cache, so no project or dependency code runs where the publishing
credential lives. The release jobs on Linux (the version pull request, tests and packing,
publishing, tagging, the upload of the standalone archives) can reach only the hosts on their
allow list (Harden-Runner in block mode). The job that builds the standalone turno-browser
executables runs on macOS, where Harden-Runner can only log connections, not block them: it
holds no write credential, checks the Node.js archives it embeds against a pinned SHA-256 and
installs packages against their lockfile integrity, and a separate Linux job with an allow list
attests and uploads its archives. The Node.js and pnpm that job runs with come from
actions/setup-node and pnpm/action-setup, pinned by commit SHA but not checked against a
checksum. `turno-cli` and `turno-browser` ship an `npm-shrinkwrap.json`, so
`npm install --global` from the registry and the Homebrew formula (`npm ci` in the package
folder) install the exact dependency tree that CI tested, and nothing in it runs an install
script. Installing a downloaded tarball (`npm install --global ./turno-cli-<version>.tgz`) does
not: npm then ignores the shrinkwrap and resolves the dependencies again. Each GitHub release
carries a CycloneDX SBOM. Details: [docs/RELEASING.md](docs/RELEASING.md).

To verify what you installed:

- On npmjs.com, each version shows its provenance: the workflow run that published it and the
  commit of the push that started that run. The tarball was packed from the version commit,
  the one its `name@version` git tag points at: the same commit, or an older one when a later
  push's run released it.
- `npm pack turno-cli@<version>`, then
  `gh attestation verify turno-cli-<version>.tgz --repo wimo-dev/turno-browser`, checks that tarball
  against the build attestation of the release.
- `npm audit signatures` checks the registry signatures and provenance of every package in a
  project that installs a turno package as a dependency.

The first version of a new package is published by hand, because npm accepts a trusted
publisher only for a package that exists; that one version has no provenance.

### Checking your setup

`turno doctor --security` checks who can read or write turno's folders (`--fix` narrows them
to owner only), who holds the mcpd port, literal secrets left in `mcp.toml`, agent configs and
backups (it names where, never the value), MCP servers that do not run an exact version, the
age of the gateway token (and profile token files older than it), and the audit log's hash
chain.
`turno identity log --verify` checks the hash chain alone and exits 1 when it is broken.

### Out of scope

- Anything another process running as your user can do: it can read the token files, the
  browser profiles and the agent config dirs. turno does not defend against local malware.
- The behavior of the agents and the MCP servers themselves.
- How you use the browser on third-party sites: that is between you and each site's terms.
