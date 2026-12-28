---
"turno-cli": patch
---

On some Macs, `turno browser do` and other commands that use the gateway refused with "port <port> is held by a process (pid 131072), which is not your mcpd" and exit 5, even though the gateway was your own. turno read the pid from the wrong netstat column on those macOS releases. It now reads the column netstat's header names. When neither netstat nor lsof can name who holds the port (lsof missing, too slow, or listing nothing), turno still sends it nothing, but says it cannot tell and why, instead of calling it another user's.
