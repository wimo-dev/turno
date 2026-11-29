---
"turno-browser": minor
---

With the default humanize (`auto`), typing into a plain search box on a public site is much faster: text of up to 12 characters is typed key by key at a fast typist's pace, and longer text is inserted in one step after the pointer clicks into the field (one `input` event of type `insertText`, no key events and no `paste` event, since a real paste would go through your system clipboard), instead of seconds of key-by-key typing. It applies only to fields that say they are a search box, outside sign-in, account, payment, checkout and support pages, on sites that are not in the identity's reputation log and that it does not sign in to (vault, health check), and on pages without a password field or a sign-out control; when the log or the vault cannot be read, it stays off. A level set in `identity.json` or with `--humanize`, and `browser_type` with `slowly: true`, keep typing as before.
