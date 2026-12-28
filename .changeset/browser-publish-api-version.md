---
"turno-cli": patch
"turno-browser": patch
---

`turno upgrade` and `turno upgrade --check` check the API of the newest turno-browser before installing it. turno-browser now publishes its API version in `package.json` as `turnoApi`, and turno reads it from the registry answer it already gets: when the major differs from the one turno speaks, or the minor is lower, nothing is installed and one line names that turno-browser and its API. Releases without the field behave as before.
