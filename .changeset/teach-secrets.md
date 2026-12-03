---
"turno-browser": patch
---

Teach mode and flow recording: a card number or expiry field named like one (`cardnumber`, `card_number`, `ccNum`, `card-expiry`) now counts as a card field without an `autocomplete` value, so a flow keeps no value for it. The vault's values are read from the secret store when teach mode or a recording starts and held in memory only, so a vault value typed by hand keeps no default before `browser_login` has run; a value of fewer than 4 characters counts only when it is the whole of what was typed.

A taught vault sign-in now takes in the fields of its form that `browser_login` fills (the user name) typed into on that page, even with other steps between or after the password, and the person's own submit is dropped only when `browser_login` will submit: with the identity's policy at `"autoSubmit": false` the submit stays a step. In the page, a text area or an editable element named like a secret now reports only its length, as an input does.
