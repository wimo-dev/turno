---
"turno-browser": patch
---

The compact snapshot keeps the ref of a wrapper whose control has none of its own. A styled radio or checkbox hides its native input from pointer events, so the snapshot gives the input no ref; the compact snapshot used to unwrap the nameless wrapper around it as well, which left the agent no ref to click.
