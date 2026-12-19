---
"turno-browser": patch
---

`turno-browser do` works when TMPDIR is long. Playwright keeps a browser's Unix socket under the temporary folder and refuses a path over 103 bytes, so the background server failed to start Chrome with "browser.bind: Socket directory path is too long". Chrome on Linux keeps its own socket there too and stopped with "Socket path too long". When that path would pass 100 bytes, the server now starts with its `TMPDIR` set to `/tmp/turno-<uid>`, a folder made with mode 0700, and with `PWTEST_SOCKETS_DIR` set to the same folder unless it was already set. A folder of that name that another user owns or that is not private is refused with a message and left as it is. Windows is not affected.
