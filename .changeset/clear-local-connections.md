---
"turno-browser": patch
---

Check resolved addresses for Chrome web requests and refuse local or restricted destinations. Off by default. Enable with `--block-private on` or `TURNO_BROWSER_BLOCK_PRIVATE=on`. Use `--allow-local <host:port>` for an explicit loopback destination.
