# tools/list

Response includes the JSON-RPC envelope. Array counts only result.tools, including delimiters.
Each token count is compact JSON UTF-8 bytes divided by four, rounded up. Stdio newlines are excluded.
Sampling enables optional tools through client capabilities. Local agent discovery is disabled.

| Server (profile) | Tools | Response bytes | Response tokens | Array bytes | Array tokens |
|---|---:|---:|---:|---:|---:|
| turno-browser@0.27.1 (default) | 77 | 64795 | 16199 | 64751 | 16188 |
| turno-browser@0.27.1 (sampling) | 80 | 68284 | 17071 | 68240 | 17060 |
| @playwright/mcp@0.0.88 (default) | 25 | 21901 | 5476 | 21857 | 5465 |
| @playwright/mcp@0.0.88 (sampling) | 25 | 21901 | 5476 | 21857 | 5465 |

## turno-browser@0.27.1 (default)

| Tool | Bytes | Tokens |
|---|---:|---:|
| browser_request_human | 3483 | 871 |
| browser_batch | 2947 | 737 |
| browser_login | 2574 | 644 |
| browser_take_screenshot | 1981 | 496 |
| browser_route | 1881 | 471 |
| browser_pdf_save | 1775 | 444 |
| browser_video_show_actions | 1682 | 421 |
| browser_record | 1580 | 395 |
| browser_route_rewrite | 1459 | 365 |
| browser_replay | 1375 | 344 |
| browser_find | 1345 | 337 |
| browser_passkey_register | 1305 | 327 |
| browser_read | 1257 | 315 |
| browser_click | 1256 | 314 |
| browser_evaluate | 1254 | 314 |
| browser_start_video | 1239 | 310 |
| browser_capture | 1221 | 306 |
| browser_emulate_media | 1197 | 300 |
| browser_fill_form | 1154 | 289 |
| browser_network_requests | 1126 | 282 |
| browser_drop | 1086 | 272 |
| browser_network_request | 995 | 249 |
| browser_console_messages | 962 | 241 |
| browser_tabs | 962 | 241 |
| browser_run_code_unsafe | 948 | 237 |
| browser_cookie_set | 944 | 236 |
| browser_snapshot | 944 | 236 |
| browser_type | 939 | 235 |
| browser_drag | 916 | 229 |
| browser_highlight | 769 | 193 |
| browser_select_option | 767 | 192 |
| browser_mouse_click_xy | 748 | 187 |
| browser_wait_for | 745 | 187 |
| browser_resume | 683 | 171 |
| browser_save_page | 659 | 165 |
| browser_hide_highlight | 645 | 162 |
| browser_video_chapter | 627 | 157 |
| browser_storage_state | 615 | 154 |
| browser_mouse_drag_xy | 611 | 153 |
| browser_set_storage_state | 601 | 151 |
| browser_cookie_delete | 593 | 149 |
| browser_hover | 586 | 147 |
| browser_network_state_set | 572 | 143 |
| browser_start_recording | 540 | 135 |
| browser_file_upload | 499 | 125 |
| browser_handle_dialog | 498 | 125 |
| browser_flows | 496 | 124 |
| browser_annotate | 485 | 122 |
| browser_resize | 485 | 122 |
| browser_cookie_list | 469 | 118 |
| browser_mouse_wheel | 465 | 117 |
| browser_unroute | 464 | 116 |
| browser_sessionstorage_set | 460 | 115 |
| browser_localstorage_set | 454 | 114 |
| browser_press_key | 447 | 112 |
| browser_mouse_move_xy | 437 | 110 |
| browser_mouse_down | 413 | 104 |
| browser_stop_recording | 410 | 103 |
| browser_sessionstorage_delete | 409 | 103 |
| browser_mouse_up | 407 | 102 |
| browser_sessionstorage_get | 404 | 101 |
| browser_localstorage_delete | 403 | 101 |
| browser_localstorage_get | 398 | 100 |
| browser_cookie_get | 390 | 98 |
| browser_navigate | 385 | 97 |
| browser_video_hide_actions | 346 | 87 |
| browser_sessionstorage_list | 339 | 85 |
| browser_localstorage_list | 333 | 84 |
| browser_sessionstorage_clear | 326 | 82 |
| browser_navigate_back | 325 | 82 |
| browser_route_list | 321 | 81 |
| browser_localstorage_clear | 320 | 80 |
| browser_close | 316 | 79 |
| browser_start_tracing | 309 | 78 |
| browser_stop_tracing | 306 | 77 |
| browser_cookie_clear | 304 | 76 |
| browser_stop_video | 302 | 76 |

## turno-browser@0.27.1 (sampling)

| Tool | Bytes | Tokens |
|---|---:|---:|
| browser_request_human | 3483 | 871 |
| browser_batch | 2947 | 737 |
| browser_login | 2574 | 644 |
| browser_take_screenshot | 1981 | 496 |
| browser_route | 1881 | 471 |
| browser_pdf_save | 1775 | 444 |
| browser_video_show_actions | 1682 | 421 |
| browser_record | 1580 | 395 |
| browser_route_rewrite | 1459 | 365 |
| browser_act | 1425 | 357 |
| browser_replay | 1375 | 344 |
| browser_find | 1345 | 337 |
| browser_passkey_register | 1305 | 327 |
| browser_read | 1257 | 315 |
| browser_click | 1256 | 314 |
| browser_evaluate | 1254 | 314 |
| browser_start_video | 1239 | 310 |
| browser_capture | 1221 | 306 |
| browser_emulate_media | 1197 | 300 |
| browser_fill_form | 1154 | 289 |
| browser_network_requests | 1126 | 282 |
| browser_extract | 1112 | 278 |
| browser_drop | 1086 | 272 |
| browser_network_request | 995 | 249 |
| browser_console_messages | 962 | 241 |
| browser_tabs | 962 | 241 |
| browser_observe | 949 | 238 |
| browser_run_code_unsafe | 948 | 237 |
| browser_cookie_set | 944 | 236 |
| browser_snapshot | 944 | 236 |
| browser_type | 939 | 235 |
| browser_drag | 916 | 229 |
| browser_highlight | 769 | 193 |
| browser_select_option | 767 | 192 |
| browser_mouse_click_xy | 748 | 187 |
| browser_wait_for | 745 | 187 |
| browser_resume | 683 | 171 |
| browser_save_page | 659 | 165 |
| browser_hide_highlight | 645 | 162 |
| browser_video_chapter | 627 | 157 |
| browser_storage_state | 615 | 154 |
| browser_mouse_drag_xy | 611 | 153 |
| browser_set_storage_state | 601 | 151 |
| browser_cookie_delete | 593 | 149 |
| browser_hover | 586 | 147 |
| browser_network_state_set | 572 | 143 |
| browser_start_recording | 540 | 135 |
| browser_file_upload | 499 | 125 |
| browser_handle_dialog | 498 | 125 |
| browser_flows | 496 | 124 |
| browser_annotate | 485 | 122 |
| browser_resize | 485 | 122 |
| browser_cookie_list | 469 | 118 |
| browser_mouse_wheel | 465 | 117 |
| browser_unroute | 464 | 116 |
| browser_sessionstorage_set | 460 | 115 |
| browser_localstorage_set | 454 | 114 |
| browser_press_key | 447 | 112 |
| browser_mouse_move_xy | 437 | 110 |
| browser_mouse_down | 413 | 104 |
| browser_stop_recording | 410 | 103 |
| browser_sessionstorage_delete | 409 | 103 |
| browser_mouse_up | 407 | 102 |
| browser_sessionstorage_get | 404 | 101 |
| browser_localstorage_delete | 403 | 101 |
| browser_localstorage_get | 398 | 100 |
| browser_cookie_get | 390 | 98 |
| browser_navigate | 385 | 97 |
| browser_video_hide_actions | 346 | 87 |
| browser_sessionstorage_list | 339 | 85 |
| browser_localstorage_list | 333 | 84 |
| browser_sessionstorage_clear | 326 | 82 |
| browser_navigate_back | 325 | 82 |
| browser_route_list | 321 | 81 |
| browser_localstorage_clear | 320 | 80 |
| browser_close | 316 | 79 |
| browser_start_tracing | 309 | 78 |
| browser_stop_tracing | 306 | 77 |
| browser_cookie_clear | 304 | 76 |
| browser_stop_video | 302 | 76 |

## @playwright/mcp@0.0.88 (default)

| Tool | Bytes | Tokens |
|---|---:|---:|
| browser_take_screenshot | 1981 | 496 |
| browser_find | 1345 | 337 |
| browser_evaluate | 1254 | 314 |
| browser_emulate_media | 1197 | 300 |
| browser_fill_form | 1154 | 289 |
| browser_network_requests | 1145 | 287 |
| browser_drop | 1086 | 272 |
| browser_network_request | 995 | 249 |
| browser_console_messages | 962 | 241 |
| browser_tabs | 962 | 241 |
| browser_click | 950 | 238 |
| browser_run_code_unsafe | 948 | 237 |
| browser_snapshot | 944 | 236 |
| browser_type | 939 | 235 |
| browser_drag | 916 | 229 |
| browser_select_option | 767 | 192 |
| browser_wait_for | 745 | 187 |
| browser_hover | 586 | 147 |
| browser_file_upload | 499 | 125 |
| browser_handle_dialog | 498 | 125 |
| browser_resize | 485 | 122 |
| browser_press_key | 447 | 112 |
| browser_navigate | 385 | 97 |
| browser_navigate_back | 325 | 82 |
| browser_close | 316 | 79 |

## @playwright/mcp@0.0.88 (sampling)

| Tool | Bytes | Tokens |
|---|---:|---:|
| browser_take_screenshot | 1981 | 496 |
| browser_find | 1345 | 337 |
| browser_evaluate | 1254 | 314 |
| browser_emulate_media | 1197 | 300 |
| browser_fill_form | 1154 | 289 |
| browser_network_requests | 1145 | 287 |
| browser_drop | 1086 | 272 |
| browser_network_request | 995 | 249 |
| browser_console_messages | 962 | 241 |
| browser_tabs | 962 | 241 |
| browser_click | 950 | 238 |
| browser_run_code_unsafe | 948 | 237 |
| browser_snapshot | 944 | 236 |
| browser_type | 939 | 235 |
| browser_drag | 916 | 229 |
| browser_select_option | 767 | 192 |
| browser_wait_for | 745 | 187 |
| browser_hover | 586 | 147 |
| browser_file_upload | 499 | 125 |
| browser_handle_dialog | 498 | 125 |
| browser_resize | 485 | 122 |
| browser_press_key | 447 | 112 |
| browser_navigate | 385 | 97 |
| browser_navigate_back | 325 | 82 |
| browser_close | 316 | 79 |
