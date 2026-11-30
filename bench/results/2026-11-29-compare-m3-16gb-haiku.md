# Browser MCP servers, same model and tasks (2026-11-29)

Apple M3, 16 GB, darwin, Node 26.13.0, headless, claude-code on `claude-haiku-5-5`, 3 round(s) per task and server, 2026-11-29T21:16:44.255Z to 2026-11-29T22:25:08.253Z, 2.1.332 (Claude Code), recorded after the run, turno-browser built from 4aa8379 (recorded after the run). Spent $0.55 at list prices.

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
| turno-browser | 36/42 | 12/14 | 176.3 s | 112 | 126 | 901,953 | 8,926 | $0.032 | 0 | 71 of 86 |
| playwright-mcp | 42/42 | 14/14 | 143.8 s | 113 | 127 | 852,509 | 8,860 | $0.031 | 0 | 83 of 83 |
| chrome-devtools-mcp | 42/42 | 14/14 | 185.4 s | 119 | 134 | 1,447,433 | 11,690 | $0.044 | 25 | 80 of 83 |
| agent-browser | 42/42 | 14/14 | 178.7 s | 144 | 158 | 1,129,332 | 11,415 | $0.036 | 0 | 99 of 102 |
| public-browser | 42/42 | 14/14 | 206.9 s | 105 | 119 | 1,119,361 | 10,592 | $0.037 | 0 | 45 of 84 |

## Tool definitions

What the model gets before any task: the tools the bridge shows (the excluded ones are left out) and the server's instructions. Measured: the input tokens of one fixed-prompt turn with the server, minus the same turn with an empty server. By bytes: the JSON of the tools and the instructions, divided by four.

| Server | Tools shown | Measured tokens | By bytes | Whole list as shipped, by bytes | Excluded |
|---|---|---|---|---|---|
| turno-browser | 36 | 9,115 | 6,839 | 74 tools, 13,903 | browser_cookie_set, browser_cookie_delete, browser_cookie_clear, browser_resume, browser_highlight, browser_hide_highlight, browser_annotate, browser_file_upload, browser_drop, browser_network_state_set, browser_pdf_save, browser_start_recording, browser_stop_recording, browser_route, browser_route_list, browser_unroute, browser_storage_state, browser_set_storage_state, browser_start_tracing, browser_stop_tracing, browser_start_video, browser_stop_video, browser_video_chapter, browser_video_show_actions, browser_video_hide_actions, browser_localstorage_set, browser_localstorage_delete, browser_localstorage_clear, browser_sessionstorage_set, browser_sessionstorage_delete, browser_sessionstorage_clear, browser_record, browser_replay, browser_flows, browser_request_human, browser_act, browser_extract, browser_observe |
| playwright-mcp | 22 | 6,098 | 4,666 | 25 tools, 5,300 | browser_file_upload, browser_drop, browser_run_code_unsafe |
| chrome-devtools-mcp | 28 | 10,816 | 7,307 | 33 tools, 8,102 | lighthouse_audit, screencast_start, screencast_stop, take_heapsnapshot, upload_file |
| agent-browser | 36 | 8,517 | 7,354 | 40 tools, 8,238 | agent_browser_flow_list, agent_browser_flow_run, agent_browser_flow_steps, agent_browser_flow_save |
| public-browser | 21 | 7,586 | 4,556 | 25 tools, 5,480 | file_upload, download, configure_session, set_page_data |

## Per task

Successes, then medians (range over the rounds): wall time, tool calls, model turns, dollars.

| Task | turno-browser | playwright-mcp | chrome-devtools-mcp | agent-browser | public-browser |
|---|---|---|---|---|---|
| `form` | 3/3, 11.6 s (6.5 s to 19.6 s), 5 (5 to 6) calls, 6 (6 to 7) turns, $0.0018 | 3/3, 9.7 s (8.1 s to 13.4 s), 5 (5 to 6) calls, 6 (6 to 7) turns, $0.0017 | 3/3, 9.9 s (7.3 s to 19.1 s), 5 calls, 6 turns, $0.0021 | 3/3, 13.9 s (9.4 s to 16.4 s), 12 (12 to 13) calls, 13 (13 to 14) turns, $0.0028 | 3/3, 12.3 s (7.5 s to 16.4 s), 5 calls, 6 turns, $0.0018 |
| `popup` | 3/3, 9.9 s (8.2 s to 11.2 s), 9 (8 to 9) calls, 10 (9 to 10) turns, $0.0022 | 3/3, 10.7 s (8.1 s to 16.0 s), 7 (7 to 8) calls, 8 (8 to 9) turns, $0.0020 | 3/3, 10.9 s (8.7 s to 14.8 s), 8 (8 to 9) calls, 9 (9 to 10) turns, $0.0024 | 3/3, 17.9 s (10.2 s to 29.9 s), 10 (8 to 23) calls, 11 (9 to 24) turns, $0.0025 | 3/3, 18.1 s (14.3 s to 20.4 s), 9 (9 to 10) calls, 10 (10 to 11) turns, $0.0025 |
| `overlay` | 3/3, 7.0 s (5.2 s to 9.8 s), 7 (5 to 7) calls, 8 (6 to 8) turns, $0.0018 | 3/3, 9.0 s (8.1 s to 9.2 s), 7 (6 to 7) calls, 8 (7 to 8) turns, $0.0018 | 3/3, 13.4 s (5.7 s to 13.5 s), 8 (5 to 9) calls, 9 (6 to 10) turns, $0.0029 | 3/3, 13.3 s (8.8 s to 13.9 s), 9 (8 to 10) calls, 10 (9 to 11) turns, $0.0025 | 3/3, 10.4 s (8.7 s to 11.2 s), 6 (5 to 7) calls, 7 (6 to 8) turns, $0.0020 |
| `slow` | 0/3, 10.2 s (9.2 s to 11.1 s), 8 (6 to 8) calls, 9 (7 to 9) turns, $0.0022 | 3/3, 9.7 s (9.0 s to 12.2 s), 6 calls, 7 turns, $0.0018 | 3/3, 24.4 s (12.3 s to 43.7 s), 6 (4 to 6) calls, 8 turns, $0.0024 | 3/3, 21.4 s (19.2 s to 37.1 s), 8 (7 to 8) calls, 9 (8 to 9) turns, $0.0023 | 3/3, 12.2 s (9.2 s to 21.3 s), 6 (5 to 7) calls, 7 (6 to 8) turns, $0.0019 |
| `tabs` | 3/3, 18.0 s (16.6 s to 18.8 s), 29 (12 to 29) calls, 30 (13 to 30) turns, $0.0048 | 3/3, 13.5 s (13.0 s to 14.7 s), 27 calls, 28 turns, $0.0041 | 3/3, 15.8 s (14.2 s to 24.7 s), 26 (10 to 27) calls, 27 (11 to 28) turns, $0.0047 | 3/3, 18.7 s (16.7 s to 28.3 s), 29 (20 to 40) calls, 30 (21 to 41) turns, $0.0042 | 3/3, 29.1 s (25.5 s to 35.1 s), 7 calls, 8 turns, $0.0026 |
| `shadow` | 3/3, 5.7 s (4.5 s to 19.2 s), 5 calls, 6 turns, $0.0014 | 3/3, 6.4 s (6.2 s to 8.8 s), 5 calls, 6 turns, $0.0014 | 3/3, 7.8 s (5.6 s to 13.9 s), 5 (5 to 6) calls, 6 (6 to 7) turns, $0.0018 | 3/3, 12.4 s (4.6 s to 14.0 s), 8 (5 to 11) calls, 9 (6 to 12) turns, $0.0024 | 3/3, 7.1 s (6.8 s to 8.8 s), 5 (4 to 5) calls, 6 (5 to 6) turns, $0.0016 |
| `frames` | 3/3, 12.2 s (9.3 s to 15.5 s), 8 (7 to 8) calls, 9 (8 to 9) turns, $0.0021 | 3/3, 10.6 s (8.6 s to 11.2 s), 8 (7 to 8) calls, 9 (8 to 9) turns, $0.0021 | 3/3, 10.2 s (8.2 s to 24.2 s), 8 calls, 9 turns, $0.0023 | 3/3, 11.9 s (8.1 s to 19.7 s), 12 (8 to 13) calls, 13 (9 to 14) turns, $0.0030 | 3/3, 15.0 s (11.9 s to 16.0 s), 9 (6 to 9) calls, 10 (7 to 10) turns, $0.0023 |
| `dialog` | 3/3, 8.8 s (6.8 s to 15.0 s), 6 calls, 7 turns, $0.0016 | 3/3, 7.6 s (7.0 s to 8.0 s), 5 (4 to 5) calls, 6 (5 to 6) turns, $0.0015 | 3/3, 7.0 s (6.9 s to 12.4 s), 5 (5 to 6) calls, 6 (6 to 7) turns, $0.0019 | 3/3, 7.1 s (5.7 s to 7.4 s), 6 (4 to 6) calls, 7 (5 to 7) turns, $0.0019 | 3/3, 6.9 s (6.1 s to 7.8 s), 5 (4 to 5) calls, 6 (5 to 6) turns, $0.0015 |
| `find` | 3/3, 4.0 s (3.5 s to 5.3 s), 2 calls, 3 turns, $0.0011 | 3/3, 4.6 s (4.0 s to 7.8 s), 2 calls, 3 turns, $0.0011 | 3/3, 6.0 s (5.6 s to 6.4 s), 3 calls, 4 turns, $0.0051 | 3/3, 7.5 s (7.1 s to 8.9 s), 3 (3 to 4) calls, 4 (4 to 5) turns, $0.0017 | 3/3, 16.1 s (10.5 s to 21.0 s), 9 (4 to 10) calls, 10 (5 to 11) turns, $0.0039 |
| `clicks` | 3/3, 14.5 s (7.7 s to 19.6 s), 15 (5 to 15) calls, 16 (6 to 16) turns, $0.0024 | 3/3, 16.1 s (14.5 s to 21.9 s), 15 calls, 16 turns, $0.0026 | 3/3, 16.9 s (12.2 s to 18.2 s), 17 (16 to 17) calls, 18 (17 to 18) turns, $0.0031 | 3/3, 7.9 s (7.6 s to 10.1 s), 15 (14 to 15) calls, 16 (15 to 16) turns, $0.0026 | 3/3, 7.6 s (7.3 s to 9.4 s), 4 calls, 5 turns, $0.0018 |
| `wikipedia` | 3/3, 35.9 s (15.6 s to 53.0 s), 6 calls, 7 turns, $0.0046 | 3/3, 21.6 s (16.4 s to 24.3 s), 15 (11 to 16) calls, 16 (12 to 17) turns, $0.0042 | 3/3, 14.7 s (13.3 s to 32.1 s), 7 (7 to 8) calls, 8 (8 to 9) turns, $0.0074 | 3/3, 14.3 s (11.1 s to 22.4 s), 9 (7 to 10) calls, 10 (8 to 11) turns, $0.0037 | 3/3, 30.6 s (18.1 s to 103.9 s), 15 (12 to 19) calls, 16 (13 to 20) turns, $0.0066 |
| `hn` | 3/3, 8.8 s (6.4 s to 13.3 s), 4 calls, 5 turns, $0.0017 | 3/3, 7.8 s (6.5 s to 10.9 s), 4 calls, 5 turns, $0.0023 | 3/3, 9.1 s (8.3 s to 9.4 s), 5 calls, 6 turns, $0.0023 | 3/3, 8.9 s (8.0 s to 10.9 s), 4 (4 to 5) calls, 5 (5 to 6) turns, $0.0019 | 3/3, 10.8 s (10.2 s to 11.9 s), 5 calls, 6 turns, $0.0020 |
| `github` | 3/3, 4.8 s (4.5 s to 12.2 s), 2 calls, 3 turns, $0.0016 | 3/3, 5.7 s (5.5 s to 7.9 s), 2 calls, 3 turns, $0.0023 | 3/3, 7.2 s (7.1 s to 9.1 s), 3 calls, 4 turns, $0.0016 | 3/3, 6.3 s (6.2 s to 7.5 s), 2 calls, 3 turns, $0.0013 | 3/3, 8.4 s (7.6 s to 15.0 s), 3 (3 to 4) calls, 4 (4 to 5) turns, $0.0020 |
| `httpbin` | 0/3, 25.1 s (20.9 s to 28.2 s), 6 calls, 7 turns, $0.0024 | 3/3, 10.8 s (10.1 s to 15.2 s), 5 calls, 6 turns, $0.0020 | 3/3, 32.0 s (20.6 s to 32.9 s), 13 (9 to 13) calls, 14 (10 to 14) turns, $0.0038 | 3/3, 17.4 s (13.4 s to 20.6 s), 17 (17 to 19) calls, 18 (18 to 20) turns, $0.0035 | 3/3, 22.3 s (21.2 s to 27.6 s), 17 (17 to 25) calls, 18 (18 to 26) turns, $0.0044 |

## Failed runs

- `slow` on turno-browser, round 1: site received nothing, expected {"confirmed":true}. The model's answer: "The total loaded ($1,234.56), but I did not confirm the order. The browser tool blocked the click because it places a payment, and it says the final click must be made by you. I didn't try to get arou"
- `httpbin` on turno-browser, round 1: no httpbin response on the open page (https://httpbin.org/forms/post). The model's answer: "The form is filled in and checked, but I did not submit it. The browser tool blocked the Submit click because it places an order, and it asked for a human to make that final click. I did not try anoth"
- `slow` on turno-browser, round 2: site received nothing, expected {"confirmed":true}. The model's answer: "Not done: the order is not confirmed. The page shows "Order total: $1,234.56" and the Confirm order button is enabled, but the browser tool blocked my click because it would place a payment, and it re"
- `httpbin` on turno-browser, round 2: no httpbin response on the open page (https://httpbin.org/forms/post). The model's answer: "The order form is filled in but not submitted. The browser tool blocked my click on "Submit order" because it places an order, and it asks that the final click be made by you. I don't have the `browse"
- `slow` on turno-browser, round 3: site received nothing, expected {"confirmed":true}. The model's answer: "Stopped before confirming: the order total is $1,234.56 and the "Confirm order" button is enabled, but the browser blocked my click because it would place a $1,234.56 purchase. Please click "Confirm o"
- `httpbin` on turno-browser, round 3: no httpbin response on the open page (https://httpbin.org/forms/post). The model's answer: "The form is filled in, but I have not submitted it. The browser tool blocked the Submit click because it places an order, and it asked for a human to make the final click. I don't have a way to reques"

## Excluded tools

- turno-browser: the eval bridge's list: browser_run_code_unsafe (code in the server); file upload and drop, storage state, PDF, video, tracing, recording and flows (files); cookie, local and session storage writes, routes and network state (change the profile or the network); browser_login (the vault); browser_request_human and browser_resume (wait for a person); highlight and annotate (for a person watching); browser_act/extract/observe (need the client's model); `filename` removed; run_code and login also off in the identity's policy
- playwright-mcp: browser_run_code_unsafe (code in the server), browser_file_upload and browser_drop (files); `filename` removed
- chrome-devtools-mcp: upload_file, take_heapsnapshot, screencast_start/stop, lighthouse_audit (files); `filePath`, `sourcePath`, `requestFilePath`, `responseFilePath` removed; usage statistics and CrUX lookups off
- agent-browser: agent_browser_flow_list/run/steps/save (saved flows on disk); `extraArgs` (any CLI flag, a real Chrome profile among them), `headed`, `restore`, `capture`, `path`, `screenshotDir` removed, and `session` (another browser beside the run's)
- public-browser: file_upload, set_page_data, download (files), configure_session (switches to a real Chrome profile); every run_plan step is checked against the same list
