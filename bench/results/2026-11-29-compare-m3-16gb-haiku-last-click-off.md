# Browser MCP servers, same model and tasks (2026-11-29)

Apple M3, 16 GB, darwin, Node 26.13.0, headless, claude-code on `claude-haiku-5-5`, 3 round(s) per task and server, 2026-11-29T22:26:48.335Z to 2026-11-29T22:28:59.937Z, 2.1.332 (Claude Code), recorded after the run, turno-browser built from 4aa8379 with uncommitted harness changes (recorded after the run). Spent $0.01 at list prices.

| Server | Version | Browser | Viewport |
|---|---|---|---|
| turno-browser-last-click-off | 0.12.1 | Chrome 158.0.8127.37 | 1280x720 |

## Totals

Successes over every run; then, over the tasks, the sum of each task's median: wall time (the CLI included), tool calls, model turns, tokens in (cache included) and out, dollars. Wrong-element actions per 1,000 checked actions on the fixture pages, then how many actions were checked of all the action calls (each action step of a batch counted): an action that names its element by selector or text, or a batch holding one, is not checked, and neither is a refused one.

| Server | Success | Tasks always passed | Wall | Calls | Turns | Tokens in | Tokens out | Dollars | Wrong/1k | Checked |
|---|---|---|---|---|---|---|---|---|---|---|
| turno-browser-last-click-off | 6/6 | 2/2 | 32.5 s | 14 | 16 | 128,497 | 1,280 | $0.004 | 0 | 3 of 3 |

## Tool definitions

What the model gets before any task: the tools the bridge shows (the excluded ones are left out) and the server's instructions. Measured: the input tokens of one fixed-prompt turn with the server, minus the same turn with an empty server. By bytes: the JSON of the tools and the instructions, divided by four.

| Server | Tools shown | Measured tokens | By bytes | Whole list as shipped, by bytes | Excluded |
|---|---|---|---|---|---|
| turno-browser-last-click-off | 36 | 9,113 | 6,839 | 74 tools, 13,903 | browser_cookie_set, browser_cookie_delete, browser_cookie_clear, browser_resume, browser_highlight, browser_hide_highlight, browser_annotate, browser_file_upload, browser_drop, browser_network_state_set, browser_pdf_save, browser_start_recording, browser_stop_recording, browser_route, browser_route_list, browser_unroute, browser_storage_state, browser_set_storage_state, browser_start_tracing, browser_stop_tracing, browser_start_video, browser_stop_video, browser_video_chapter, browser_video_show_actions, browser_video_hide_actions, browser_localstorage_set, browser_localstorage_delete, browser_localstorage_clear, browser_sessionstorage_set, browser_sessionstorage_delete, browser_sessionstorage_clear, browser_record, browser_replay, browser_flows, browser_request_human, browser_act, browser_extract, browser_observe |

## Per task

Successes, then medians (range over the rounds): wall time, tool calls, model turns, dollars.

| Task | turno-browser-last-click-off |
|---|---|
| `slow` | 3/3, 14.3 s (11.1 s to 14.8 s), 8 (6 to 8) calls, 9 (7 to 9) turns, $0.0020 |
| `httpbin` | 3/3, 18.1 s (17.0 s to 19.5 s), 6 (5 to 6) calls, 7 (6 to 7) turns, $0.0022 |

## Failed runs

None.

## Excluded tools

- turno-browser-last-click-off: as turno-browser
