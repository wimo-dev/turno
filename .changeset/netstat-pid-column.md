---
"turno-cli": patch
---

On macOS, turno reads who holds the gateway's port from netstat's process column only. A netstat row laid out a little differently no longer makes turno take a buffer size for the pid and refuse its own gateway with exit 5.
