---
"turno-browser": patch
---

browser_solve_captcha's answer names a solved checkbox by where it sits among the checkboxes of the page, in the order the page shows them, and counts the ones the policy names too: "widget 2 of 3 on the page" where 0.32.1 counted only the checkboxes the call could answer and said "the first of 2". An invisible widget takes no place in the count.
