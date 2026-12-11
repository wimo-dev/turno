---
"turno-browser": patch
---

The URL mask leaves a path segment or a plainly named parameter made of readable words (`/help/TermsOfUseOverview`, `?view=QuietHarborLantern`) as it is, so a page title that repeats such a name stays readable too. Each piece of the name, cut at a capital, a dash or an underscore, must read as a word; random tokens never do, and a value under a credential's name or from the vault stays hidden whatever its shape.
