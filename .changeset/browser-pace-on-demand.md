---
"turno-browser": patch
---

The pace's route is registered on the browser only while something needs it: a budget or a default gap, or the policy's navigation guard, and it can be turned on for a set time and goes off by itself when that time ends. Only a budget or a default gap makes a request wait for Chrome's report of who began it, so an identity with the policy's guard and no pace sees no added wait. An identity with no budgets no longer reads its `pace.json`, so a file left from an earlier pace cannot keep its server from starting.
