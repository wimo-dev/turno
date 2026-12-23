---
"turno-browser": minor
---

Add `unavailable` to `ChallengeKind`: the site cannot serve the page right now (its server is down, a gateway timed out, maintenance), so another browser or address does not help and the caller should try again later. A site's own server error or maintenance page, which used to come back as `block` (a CDN's or WAF's origin error page with the vendor's mark) or as `undefined`, now comes back as `unavailable` from `classifyChallenge` and `classifyPage`. The reputation log does not record it, and it does not call a person; the tool result's `Challenge` section tells the agent to try again later.

Behavior change: `ChallengeKind` has a new member. Code with an exhaustive `switch` over it, or a `Record<ChallengeKind, ...>`, must add a case for `unavailable`.
