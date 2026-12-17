---
"turno-browser": patch
---

The exit lookup's salt unlinks a bad salt only while it is still the file it checked (same inode, device and ctime) and still reads bad, so a good salt another process linked in on the freed inode stays, says once per process when its folder takes no hard links (so no exit point is kept), and on creating a salt unlinks the temp files a process left there over a minute ago.
