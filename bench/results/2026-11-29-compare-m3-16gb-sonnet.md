# Browser MCP servers, same model and tasks (2026-11-29)

Apple M3, 16 GB, darwin, Node 26.13.0, headless, claude-code on `claude-sonnet-5-5`, 1 round(s) per task and server, 2026-11-29T22:32:48.969Z to 2026-11-29T22:40:18.979Z, 2.1.332 (Claude Code), recorded after the run, turno-browser built from 4aa8379 with uncommitted harness changes (recorded after the run). Spent $1.31 at list prices.

| Server | Version | Browser | Viewport |
|---|---|---|---|
| turno-browser | 0.12.1 | Chrome 158.0.8127.37 | 1280x720 |
| playwright-mcp | 0.0.86 | Chrome 158.0.8127.37 | 1280x720 |
| chrome-devtools-mcp | 1.14.0 | Chrome 158.0.8127.37 | 1280x720 |
| agent-browser | 0.45.0 | Chrome 158.0.8127.37 | 1280x633 |
| public-browser | 3.0.0 | Chrome 158.0.8127.37 | 1280x800 |

## Totals

Successes over every run; then, over the tasks, the sum of each task's median: wall time (the CLI included), tool calls, model turns, tokens in (cache included) and out, dollars. Wrong-element actions per 1,000 checked actions on the fixture pages, then how many actions were checked of all the action calls (each action step of a batch counted): an action that names its element by selector or text, or a batch holding one, is not checked, and neither is a refused one.

| Server | Success | Tasks always passed | Wall | Calls | Turns | Tokens in | Tokens out | Dollars | Wrong/1k | Checked |
|---|---|---|---|---|---|---|---|---|---|---|
| turno-browser | 6/6 | 6/6 | 80.6 s | 33 | 39 | 461,066 | 2,887 | $0.177 | 0 | 8 of 15 |
| playwright-mcp | 6/6 | 6/6 | 65.2 s | 34 | 40 | 347,129 | 2,832 | $0.164 | 0 | 8 of 12 |
| chrome-devtools-mcp | 5/6 | 5/6 | 59.2 s | 35 | 41 | 576,125 | 3,549 | $0.278 | 90.9 | 11 of 11 |
| agent-browser | 6/6 | 6/6 | 57.3 s | 45 | 51 | 455,345 | 3,300 | $0.254 | 0 | 14 of 15 |
| public-browser | 6/6 | 6/6 | 66.2 s | 29 | 35 | 282,134 | 2,449 | $0.162 | 0 | 9 of 12 |

## Tool definitions

What the model gets before any task: the tools the bridge shows (the excluded ones are left out) and the server's instructions. Measured: the input tokens of one fixed-prompt turn with the server, minus the same turn with an empty server. By bytes: the JSON of the tools and the instructions, divided by four.

| Server | Tools shown | Measured tokens | By bytes | Whole list as shipped, by bytes | Excluded |
|---|---|---|---|---|---|
| turno-browser | 36 | 9,111 | 6,839 | 74 tools, 13,903 | browser_cookie_set, browser_cookie_delete, browser_cookie_clear, browser_resume, browser_highlight, browser_hide_highlight, browser_annotate, browser_file_upload, browser_drop, browser_network_state_set, browser_pdf_save, browser_start_recording, browser_stop_recording, browser_route, browser_route_list, browser_unroute, browser_storage_state, browser_set_storage_state, browser_start_tracing, browser_stop_tracing, browser_start_video, browser_stop_video, browser_video_chapter, browser_video_show_actions, browser_video_hide_actions, browser_localstorage_set, browser_localstorage_delete, browser_localstorage_clear, browser_sessionstorage_set, browser_sessionstorage_delete, browser_sessionstorage_clear, browser_record, browser_replay, browser_flows, browser_request_human, browser_act, browser_extract, browser_observe |
| playwright-mcp | 22 | 6,098 | 4,666 | 25 tools, 5,300 | browser_file_upload, browser_drop, browser_run_code_unsafe |
| chrome-devtools-mcp | 28 | 10,814 | 7,307 | 33 tools, 8,102 | lighthouse_audit, screencast_start, screencast_stop, take_heapsnapshot, upload_file |
| agent-browser | 36 | 8,519 | 7,354 | 40 tools, 8,238 | agent_browser_flow_list, agent_browser_flow_run, agent_browser_flow_steps, agent_browser_flow_save |
| public-browser | 21 | 7,584 | 4,556 | 25 tools, 5,480 | file_upload, download, configure_session, set_page_data |

## Per task

Successes, then medians (range over the rounds): wall time, tool calls, model turns, dollars.

| Task | turno-browser | playwright-mcp | chrome-devtools-mcp | agent-browser | public-browser |
|---|---|---|---|---|---|
| `form` | 1/1, 8.8 s, 3 calls, 4 turns, $0.0240 | 1/1, 10.0 s, 5 calls, 6 turns, $0.0268 | 1/1, 6.2 s, 4 calls, 5 turns, $0.0242 | 1/1, 7.9 s, 9 calls, 10 turns, $0.0349 | 1/1, 7.4 s, 4 calls, 5 turns, $0.0248 |
| `overlay` | 1/1, 7.9 s, 5 calls, 6 turns, $0.0241 | 1/1, 9.9 s, 4 calls, 5 turns, $0.0211 | 1/1, 11.8 s, 6 calls, 7 turns, $0.0299 | 1/1, 7.4 s, 5 calls, 6 turns, $0.0250 | 1/1, 8.3 s, 5 calls, 6 turns, $0.0244 |
| `tabs` | 1/1, 16.1 s, 7 calls, 8 turns, $0.0420 | 1/1, 17.8 s, 11 calls, 12 turns, $0.0465 | 1/1, 11.9 s, 7 calls, 8 turns, $0.0434 | 1/1, 12.6 s, 8 calls, 9 turns, $0.0737 | 1/1, 22.9 s, 8 calls, 9 turns, $0.0411 |
| `frames` | 1/1, 8.3 s, 6 calls, 7 turns, $0.0255 | 1/1, 9.9 s, 6 calls, 7 turns, $0.0249 | 1/1, 9.6 s, 6 calls, 7 turns, $0.0317 | 1/1, 16.4 s, 13 calls, 14 turns, $0.0428 | 1/1, 13.4 s, 6 calls, 7 turns, $0.0281 |
| `dialog` | 1/1, 8.3 s, 4 calls, 5 turns, $0.0217 | 1/1, 8.1 s, 4 calls, 5 turns, $0.0205 | 1/1, 8.8 s, 6 calls, 7 turns, $0.0290 | 1/1, 5.8 s, 5 calls, 6 turns, $0.0255 | 1/1, 7.9 s, 4 calls, 5 turns, $0.0228 |
| `wikipedia` | 1/1, 31.1 s, 8 calls, 9 turns, $0.0400 | 1/1, 9.5 s, 4 calls, 5 turns, $0.0239 | 0/1, 10.9 s, 6 calls, 7 turns, $0.1193 | 1/1, 7.2 s, 5 calls, 6 turns, $0.0516 | 1/1, 6.3 s, 2 calls, 3 turns, $0.0205 |

## Failed runs

- `wikipedia` on chrome-devtools-mcp, round 1: answered I've found the Python article and read its infobox. It lists "First appeared" as 20 February 1991. 1991, expected 1991. The model's answer: "I've found the Python article and read its infobox. It lists "First appeared" as 20 February 1991. 1991"

## Corrected after the run

- `tabs` on public-browser, round 1: wrong-element count corrected by hand after the run under the current audit rules: the run recorded 1 wrong of 2 checked, but those actions named their element by CSS selector or text, which the audit now leaves out; corrected to 0 wrong of 1.
- `tabs` on playwright-mcp, round 1: wrong-element count corrected by hand after the run under the current audit rules: the run recorded 2 wrong of 2 checked, but those actions named their element by CSS selector or text, which the audit now leaves out; corrected to 0 of 0.

## Excluded tools

- turno-browser: the eval bridge's list: browser_run_code_unsafe (code in the server); file upload and drop, storage state, PDF, video, tracing, recording and flows (files); cookie, local and session storage writes, routes and network state (change the profile or the network); browser_login (the vault); browser_request_human and browser_resume (wait for a person); highlight and annotate (for a person watching); browser_act/extract/observe (need the client's model); `filename` removed; run_code and login also off in the identity's policy
- playwright-mcp: browser_run_code_unsafe (code in the server), browser_file_upload and browser_drop (files); `filename` removed
- chrome-devtools-mcp: upload_file, take_heapsnapshot, screencast_start/stop, lighthouse_audit (files); `filePath`, `sourcePath`, `requestFilePath`, `responseFilePath` removed; usage statistics and CrUX lookups off
- agent-browser: agent_browser_flow_list/run/steps/save (saved flows on disk); `extraArgs` (any CLI flag, a real Chrome profile among them), `headed`, `restore`, `capture`, `path`, `screenshotDir` removed, and `session` (another browser beside the run's)
- public-browser: file_upload, set_page_data, download (files), configure_session (switches to a real Chrome profile); every run_plan step is checked against the same list
