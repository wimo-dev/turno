---
"turno-browser": minor
"turno-cli": patch
---

Every screenshot turno-browser takes of a page, `browser_take_screenshot` of the page or of one element, the screenshot of `browser_save_page` and a recording's screenshot included, covers each input and text area that holds a password, a one-time code, a card number, a value named like a secret, or a value turno hides from results (such as a vault value), and the result says how many fields it covers. A value the page shows elsewhere, and a PDF, are not covered.

turno-browser-mcp takes `--strict-captures on` (or `TURNO_BROWSER_STRICT_CAPTURES=on`): a tab a vault value or a typed secret went into takes no screenshot or PDF while it shows that site. It is off unless you turn it on; `turno-browser doctor` and `turno-browser show <id>` list it when an mcp.toml server turns it on.
