---
"turno-cli": patch
---

With only Grok Build's `grok` installed, a `cursor-agent-<profile>` launcher stops and says why it does not run it (grok documents no sign-in per profile) and what to run instead. `turno doctor` reports `grok` in place of `cursor-agent`, and warns when `[compat.cursor] mcps = false` in `~/.grok/config.toml` keeps Grok Build from reading `~/.cursor/mcp.json`.
