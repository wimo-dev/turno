---
"turno-browser": patch
---

Passkey fixes for flows, teach mode, the vault index and `vault passkey add`.

- A flow with a passkey sign-in (`browser_login` with `method: "passkey"`) is saved in flow format 3. turno-browser 0.14.5 read such a flow as format 1 and replayed the step as a password sign-in; it now refuses it with "update turno-browser". Flows without one keep format 1 or 2, and this release reads all three.
- A password sign-in, taught by typing the password or recorded from the agent's `browser_login`, is saved with `method: "password"`, and a replay signs in with the password whenever the person's own submit of the sign-in follows the step (flows taught before this release too). Under `auto`, a site that had started offering passkeys signed in with one, and the taught submit then ran on the signed-in page.
- Teach mode folds a click into a passkey sign-in only when that click started it: a passkey dialog (not autofill) asked for by the tab's top document within 3 seconds of the click. Autofill, a request from a frame, a request the page made on its own later, and a passkey registration keep the click as a step.
- Teach mode records no passkey sign-in, and wraps nothing on the page, when the identity's policy sets `passkey.userVerification` to `"person"`, since replay refuses the passkey method there; the click stays a step.
- The vault index is written as version 2 only while some site holds a passkey that is not revoked, or has no password. A vault whose passkeys are all revoked, and whose sites all have a password, goes back to version 1, which turno-browser 0.14 reads; the revocations stay in the index.
- `vault passkey add`: when the page in its window asks to sign in with a passkey, the terminal says once that the window only adds one (no passkey dialog appears there) and to sign in another way first. The window stays open. The opening line says so too.
