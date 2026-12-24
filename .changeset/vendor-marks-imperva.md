---
"turno-browser": patch
---

`classifyChallenge` and `classifyPage` know Imperva's page that shows the incident ID before its name ("Incident ID: … Powered by Imperva") as a block. A vendor's mark found in a page's text no longer counts on a page that asks for a password, so a sign-in whose footer says "Connection timed out?" next to a reference number is no longer read as `block` or `unavailable`. `classifyPage` reads no `unavailable` site when one of the page's frames has a field a person sees (an input, a select, a text area or an editable element).
