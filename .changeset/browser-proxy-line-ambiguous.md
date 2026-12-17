---
"turno-browser": patch
---

`set --proxy` refuses a line without a user whose host is one word, such as `name:12345`, which could be a user and a password, instead of reading it as a host and a port, and a port above 65535 without repeating the line.
