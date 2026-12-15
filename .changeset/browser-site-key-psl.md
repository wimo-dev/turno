---
"turno-browser": patch
---

Sites on shared hosting platforms now count separately for the health check, the pace's gap between requests to one site, and the reputation `--site` filter: the site of a host is its registrable domain under the public suffix list, so two tenants of the same hosting platform are two sites. A host the list has no domain for, an IP address or `localhost`, is still its own site.
