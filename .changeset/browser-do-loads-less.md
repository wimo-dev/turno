---
"turno-browser": patch
---

`turno-browser do` loads only what it needs: the client of the background server and its own commands, not the browser host, the doctor, the vault and the engines behind the other commands, so each call has less to load before it connects. `turno-browser --version` loads no browser code. The other commands load the same code as before, when one of them runs.
