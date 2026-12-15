---
"turno-browser": minor
---

The reputation log now records which engine saw each challenge and api-block line, and, for the chrome engine, which browser (`chrome`, `edge`, `brave`, `chromium`, `chrome-for-testing`, or `other`). `reputation` shows this in a `seen by` column (`seenBy` in `--json`), so a block seen in one browser is not read as applying to all. Lines written before this change show as `unknown`. `reputation --site <host>` keeps one site's lines, matching hosts by site the way the browser groups them (`example.com` also covers `mail.example.com`).
