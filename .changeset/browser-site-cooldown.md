---
"turno-browser": patch
---

After a site refuses a fetch of its own pages with high confidence (a Cloudflare or Akamai header), the site cools down: for 15 minutes (60 in attach mode) a call with a `url` of that site fails with `SITE_COOLDOWN`, the minutes left and the time it ends. A `possible` refusal never starts one. An identity's own profile keeps it across restarts in `cooldown.json`; attach mode keeps it in memory only.
