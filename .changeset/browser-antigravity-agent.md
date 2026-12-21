---
"turno-browser": minor
---

`turno-browser setup antigravity` prints how Antigravity CLI gets an identity, and `turno-browser init --agent antigravity --yes` registers it with `agy mcp add`; without `agy` on the PATH they print the `mcpServers` entry to paste into `~/.gemini/config/mcp_config.json`. `doctor` and `remove` read that file too, and `doctor` warns when the entry is disabled there. Gemini CLI is unchanged. When `init --yes` finds neither an earlier entry nor the chosen program (`gemini` or `agy`), it says whether the other one is on the PATH.
