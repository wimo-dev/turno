---
"turno-cli": minor
---

`turno mcp login` can now finish on a machine without a browser. With `--no-browser` it prints the link; open it on any machine, and when that browser ends on a page that cannot load (it was sent back to its own `127.0.0.1`), copy that page's address and paste it into the waiting `turno mcp login`. A pipe on stdin works too; stdin is read only when the link is printed, so a browser that opens on the same machine leaves it alone. turno takes only the address of that login, checks it like an answer that reached the callback, never prints it back, and gives other text a short reason and another try. The callback still works, and whichever answer comes first is used. Where turno may not ask (`TURNO_NO_INPUT=1`, `--no-input`, an agent session) it does not read the terminal and says so.

`turno mcp login --port <n>` fixes the callback port (1024 to 65535), so it can be forwarded before you start, for example with `ssh -L`. turno stops with a clear message when the port is taken. The redirect URI is then `http://127.0.0.1:<n>/callback`, which dynamic client registration registers for you; a client you registered by hand, or a client metadata document, must list it.
