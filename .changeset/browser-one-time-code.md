---
"turno-browser": minor
---

A sign-in page that asks for a one-time code (by email, by SMS or from an authenticator app) is now a challenge kind of its own, `code`, in English, Spanish and Portuguese, instead of an ordinary form. The result's `Challenge` section says where the code comes from and who types it: `browser_login` when the code comes from an authenticator app whose secret the vault keeps (and the policy does not turn TOTP off), otherwise the person, who gets a notification; the agent is told never to guess a code. A page counts only when it has a field for the code, so a sign-in form that mentions a code, help about two-step verification a promo code field or a card's security code stays a normal page, and a captcha that asks for the code in its picture stays a captcha (an invisible captcha on a code page does not count). Code pages are not written to the reputation log.
