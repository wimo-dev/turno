---
"turno-browser": patch
---

browser_solve_captcha's answer names a solved checkbox by where it sits among the visible checkboxes of the page, in the order the page shows them, and counts every one of them: "widget 2 of 3 on the page" where 0.32.1 counted only the checkboxes the call could answer and said "the first of 2". A widget the page shows as invisible takes no place in the count.
