---
"turno-core": patch
"turno-cli": patch
"turno-browser": patch
---

A command run by Gemini CLI (`GEMINI_CLI`) counts as an agent session, like one run by Claude Code, Codex, Copilot CLI or Cursor: turno and turno-browser ask it no question, and `vault passkey export` and `export --with-vault` refuse to run there.
