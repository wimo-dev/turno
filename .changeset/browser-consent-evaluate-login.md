---
"turno-browser": minor
---

With `--consent full`, a site where the agent ran only `browser_evaluate` is not kept on disk: the same server still refuses `browser_login` there, and a later server signs in without `turno-browser clear-site`.
