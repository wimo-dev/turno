# Benchmarks

## MCP server memory

turno is about switching accounts and keeping everything else; its MCP gateway is one part of
that, and this page measures what the gateway does to memory. The gateway started from an
informal reading on 2026-11-11, before this benchmark existed: 18 Claude Code sessions open on a
16 GB Mac, with about 11.7 GB of physical footprint in MCP server processes, most of them copies
of the same few servers. How that was read is not in the repository, so it is not a result. This
benchmark reproduces the effect with public servers so anyone can check the claim.

### Method

`bench/mcp-ram.mjs` installs six popular local MCP servers into a temporary folder (no API keys
needed, versions pinned in the script):

- `@playwright/mcp`
- `chrome-devtools-mcp`
- `@modelcontextprotocol/server-filesystem`
- `@modelcontextprotocol/server-memory`
- `@modelcontextprotocol/server-sequential-thinking`
- `@upstash/context7-mcp`

It then measures three setups with N simulated sessions. Each session does what an agent does
when it starts: `initialize` and `tools/list` on every server. Through the gateway, each session sends its own
profile token, as a config written by `turno mcp sync` does.

| Setup | What runs |
|---|---|
| **Direct** | every session starts every server over stdio, as with a plain `mcpServers` entry (`--npx` starts them through `npx -y`, as most server READMEs suggest) |
| **turno, all servers running** | one `mcpd` (shared scope) with an empty tool cache: each server starts once to learn its tools and stays up for every session |
| **turno, idle** | `mcpd` restarted with the cache the first round wrote: the tool lists come from the cache and no server starts until a tool is called |

Memory is the sum of the resident set size (RSS) of every process involved, read from `ps`
three seconds after the last session connected. Since 2026-11-30 the result also splits it by process:
`mcpd` itself and each server with its child processes. The script uses a throwaway `HOME` and never
reads or changes your own configuration.

```sh
pnpm install && pnpm build
node bench/mcp-ram.mjs --sessions 8 --out bench/results/mine.json
node bench/mcp-ram.mjs --sessions 4 --npx
```

### Results

Apple M3, 16 GB, macOS, Node 26.13, 2026-11-16 (raw output in [bench/results](bench/results)):

| Sessions | Direct | turno, all servers running | turno, idle |
|---|---|---|---|
| 4 | 1,410 MiB, 28 processes | 692 MiB, 8 processes | 101 MiB, 1 process |
| 8 | 3,163 MiB, 56 processes | 847 MiB, 8 processes | 103 MiB, 1 process |
| 4, servers through `npx -y` | 3,123 MiB, 52 processes | | |

With 8 sessions the gateway uses 73% less memory while every server runs and 97% less while they
are idle. Direct memory grows with every session. The gateway's total is noisy: in this table it
rose from 692 to 847 MiB, and two four-session runs of the same setup differed by 52 MiB. A
rerun on 2026-11-30, on a machine shared with other sessions (1-minute load average 51 to 91),
split memory by process: `mcpd` itself took 59 to 96 MiB and the six servers 346 to 594 MiB. Its
four gateway runs, two with four sessions and two with eight, came out at 405 and 409 MiB (one
with four sessions, one with eight) and 659 and 665 MiB (likewise), with every server process
larger in the last two. At this noise level these runs do not show growth from four to eight
sessions; `mcpd` stayed between 59 and 96 MiB and most of the spread was in the servers.

### Caveats

- RSS counts shared pages once per process, so sums overstate real pressure somewhat for both
  setups. Activity Monitor's "Memory" column (physical footprint) gives lower absolute numbers
  but the same ratio.
- Servers that keep state per session (a browser driven by one agent at a time) should run with
  `scope = "session"` or `exclusive = true`, which gives back some of the saving. Stateless
  servers (docs, search, memory, issue trackers) share safely.
- Servers that open a browser or index files use much more memory once a tool runs; this
  benchmark only starts them and lists their tools, which is what every session pays even if it
  never calls them.
- Run it on your own machine with your own servers before quoting a number: `turno mcp list`
  shows what you run, and the script's `SERVERS` list is easy to edit.

## turno-browser evaluation suite

The browser server has its own benchmarks in `bench/browser`; [the docs page](https://turno.wimo.dev/docs/benchmarks#turno-browser) describes each of them. The evaluation suite runs eleven scripted tasks on local pages, the same calls in every configuration, and checks the result from what the page received.

### Results

A devbox (Linux, 8 cores, AMD EPYC 7R13, 31 GB), Chrome 159 headless, at normal priority, three rounds in one run with the configurations in turn and the order rotating each round. Each part of the run started only while the 1-minute load average was under 2. The build before the changes that make a call return sooner is commit `96874153`.

| Configuration | Suite, median of three round totals | Passed | Actions on another element than the one named |
|---|---|---|---|
| `default`, build before | 16,818 ms | 33 of 33 | 0 of 111 |
| `default`, build with the changes | 13,502 ms | 33 of 33 | 0 of 111 |
| `lean`, build before | 11,364 ms | 33 of 33 | 0 of 111 |
| `lean`, build with the changes | 11,817 ms | 33 of 33 | 0 of 111 |

`lean` is the `identity.json` keys `"cursor": "off"`, `"live": {"enabled": false}` and `"record": {"screenshots": false, "flows": false}`. A click took 258 ms at the median before the changes and 231 ms with them, `browser_fill_form` 369 and 193 ms, and a click on a link to a page that changes every frame 11,167 and 703 ms. A call that only reads takes about as long as before (`browser_snapshot` 14 and 15 ms): it does not wait for the screenshot of the action before it. With a pause of 1 s before each call, one round of every task spent 11,237 ms in calls with `default` after the changes and 10,269 ms with `lean` before them. The per-task and per-tool times are in the docs page; the busy-page times come from `node bench/browser/wait-ceiling.mjs --before <build> --runs 5`.
