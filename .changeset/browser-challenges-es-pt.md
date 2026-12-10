---
"turno-browser": minor
---

Challenge pages in Spanish and Portuguese, not only English: captchas, "verify it's you", access denied and rate limits ("demasiadas solicitudes", "muitas requisições"), and two new kinds, a locked account (logged, counted in `turno-browser reputation`, and the agent is told to stop signing in) and a session that ended (the agent is pointed to `browser_login`; not logged). The block pages of Cloudflare, Akamai, Imperva, F5 and Radware count in any language. A sign-in by hand also finds Spanish and Portuguese sign-out links (`cerrar-sesion`, `encerrar-sessao`) and `logoff`. Hidden text, link text and questions ("Account locked?") never count, and next to a password field a lock or a block counts only in an alert, so a normal sign-in page stays a normal page.
