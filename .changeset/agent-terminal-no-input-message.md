---
"turno-core": patch
"turno-browser": patch
"turno-cli": patch
---

On a terminal where only an agent's session variable (inherited by a terminal an agent opened) keeps turno from asking, the message now names that variable and the way out: a person at that terminal can run the command with `TURNO_NO_INPUT=0`. When turno asks, and when it does not, is unchanged.
