# turno-input on macOS: the checklist

Tests never post real input on a person's machine, so the macOS backend has this checklist.

**CI runs it.** The `input macos` workflow (`.github/workflows/input-macos.yml`) runs items 2 to 6 against the real helper on a GitHub-hosted runner, which has nobody at it and already holds both grants: `ci/checklist.py` drives the helper, and `ci/checklist.swift` is the window that records what reaches it and the person's input, sent untagged from another process. It runs when `native/turno-input` changes and before a helper version is published. It runs on Apple silicon (`macos-latest`); on Intel (`macos-15-intel`) CI builds the x64 binary, runs the layout tests and asks it `hello`, but does not run the checklist.

CI cannot show three things, so check them here when you can:
- the first use, when the grants are missing (item 1; the code path is covered by the unit tests in `src/macos_grants.rs`);
- input from a real mouse and keyboard rather than from another process;
- the whole checklist on an Intel Mac.

## Before you start

- Build the helper: `cargo build --release` in `native/turno-input`, then `codesign -s - --force target/release/turno-input`.
- Open a terminal and start it: `TURNO_INPUT_LOCK_DIR=/tmp/turno-input-locks target/release/turno-input`. It reads one JSON request per line; paste each request below as one line and read the answer it prints.
- Every new build is a new binary to macOS: grant Accessibility and Input Monitoring again after each update.

## The checklist

1. **Grants.**
   - Remove turno-input from the Accessibility and Input Monitoring lists in System Settings (under Privacy), if it is listed.
   - `{"id":1,"op":"hello"}` answers both grants `false`.
   - `{"id":2,"op":"post","events":[{"type":"move","x":10,"y":10}]}` answers `INPUT_GRANT`, naming Accessibility, and the pointer does not move.
   - `{"id":3,"op":"openSettings","pane":"accessibility"}` shows the system prompt and opens the Accessibility pane. Check that the list names turno-input itself, not the terminal; grant it.
   - `{"id":4,"op":"openSettings","pane":"inputMonitoring"}` does the same for Input Monitoring; grant it.
   - Without restarting the helper, `{"id":5,"op":"hello"}` answers both grants `true`, and a `post` now runs (if macOS asks to restart the helper for Input Monitoring, note it).
2. **A click at a point.** Open TextEdit with a few lines of text. Note a point inside its text with `{"id":6,"op":"cursor"}` after you put the pointer there, move the pointer away, then post `move` to that point, `down` and `up` with button `left`. The caret lands at that point, and `{"id":7,"op":"windowAt","x":…,"y":…}` and `{"id":8,"op":"frontmost"}` name TextEdit's process.
3. **Typing on a Spanish (Latin America) layout.** Select the Spanish (Latin America) layout from the input menu. With TextEdit in front, post the `char` events for `ñ`, `¿`, `@` and `á`. TextEdit shows `ñ¿@á`. A character the layout cannot type (for example `€` if it has none) answers `INPUT_UNTYPABLE` and types nothing.
4. **The person stops a long move.** `{"id":9,"op":"watch","on":true}`, then post 60 `move` events 50 ms apart (`sleep` between them). Move the mouse while they run: the post answers `INPUT_TAKEN_OVER` ("the person took over"), a `user-input` event of kind `mouse` comes, and the pointer stays with you.
5. **Escape twice.** With `watch` off, post `down` with button `left` followed by a long `sleep`. Press Escape twice within a second: the post answers `INPUT_TAKEN_OVER` ("a double Escape"), a `kill` event comes, and the button is up (a drag in TextEdit ends).
6. **The confirmation dialog.** `{"id":10,"op":"confirm","title":"turno-input","message":"Allow?","timeoutMs":60000}` shows a dialog in front of the other windows; Allow answers `{"ok":true}`. With `timeoutMs` 2000 and no answer, the dialog closes and the answer is `{"ok":false}`.
7. **Exit.** Close stdin (Control-D): the helper exits with 0.

Note the helper version (`hello`), the macOS version and the Mac's processor with the result.
