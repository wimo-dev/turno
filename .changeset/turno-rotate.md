---
"turno-cli": minor
---

`turno rotate` moves a live Claude Code session to another of your accounts before its own account is used up: a watcher, which `turno rotate install` runs as a LaunchAgent or a systemd user unit, asks a session whose account reached `rotate.threshold` to pause, ends it, and continues the same conversation under the profile with the most room, in its Orca terminal or tmux pane and in the folder it began in. It never moves a session onto or off a profile in `rotate.exclude`, never types into a session that is not idle, and never runs two copies of a conversation; `turno rotate status`, `now`, `pause`, `resume` and `clear` steer it.
