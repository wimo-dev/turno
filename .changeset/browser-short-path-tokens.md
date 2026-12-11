---
"turno-browser": patch
---

A random path segment reads a mark even when its alphabet is short (hex, base32) or some of its characters repeat, and a literal `+` in a path counts as the segment's own character. In a URL, a mark also stands for a slug or `UPPER_SNAKE` name of 16 to 23 characters, one-case words run together of 16 characters or more, a slug of any length with a digit or a capital, and a number of 16 to 19 digits (such as a post ID); the tab title stays readable, a masked URL passed back to a tool still opens the page, and a recorded flow saves the plain address for such a segment, so a later server replays it; after a credential's or a link secret's segment (`/files/<16 digits>`) such a segment keeps its mark in the flow. A recorded or taught flow saves a credential-like value in a page address as a mark, and a replayed step still matches its page when the page's address holds a masked value.
