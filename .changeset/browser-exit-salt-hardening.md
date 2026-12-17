---
"turno-browser": patch
---

The exit lookup's salt unlinks a bad salt only while it is still the file it checked (same inode, device and ctime) and still reads bad, so a good salt another process linked in on the freed inode stays, says once per process when its folder takes no hard links (so no exit point is kept), and on creating a salt unlinks the temp files a process left there over a minute ago. A window remains between that last check and the unlink, as long as the process goes without CPU: under load one process can still unlink a salt another just linked in. That costs one more lookup and never gives a wrong exit point.
