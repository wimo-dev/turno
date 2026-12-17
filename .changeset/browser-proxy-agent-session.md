---
"turno-browser": minor
---

`set` and `add` refuse every proxy flag (`--proxy`, `--proxy-server`, `--proxy-username`, `--proxy-password`, `--no-proxy`) in an agent session, and `import` refuses a file that changes the proxy there, even with `--yes`: an identity's proxy is set only from your own terminal.
