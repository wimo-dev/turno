---
"turno-core": patch
---

A `--help` or `-h` after `--` belongs to the command a subcommand runs (`turno mcp add <name> -- <command> --help`), not to the subcommand.
