---
"turno-browser": patch
---

A random path segment reads a mark even when its alphabet is short (hex, base32) or some of its characters repeat. A dashed slug of 16 to 23 characters, or a number of 16 to 19 digits, reads a mark in a URL too; the tab title stays readable, and a masked URL passed back to a tool still opens the page.
