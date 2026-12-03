---
"turno-core": patch
"turno-cli": patch
"turno-browser": patch
---

The macOS Keychain store takes values longer than one `security` command line, such as OAuth records with large tokens, and values with a tab or a non-ASCII character. `security -i` reads at most 4095 bytes per command, so a longer value was cut short and the login or `secret set` failed; and `security find-generic-password -w` prints a value with any byte outside printable ASCII in hex, so such a value read back wrong. Those values are now stored as base64 in several items, `<name>#part:<id>:<n>`, and the item itself points at them with their count and SHA-256; reading checks the hash, and replacing or removing the item removes its parts. Values up to 64 KiB are accepted; short printable values are stored as before. The store always runs `/usr/bin/security`, the binary its items trust, instead of the first `security` on PATH. `turno mcp login` replaces, and `turno mcp logout` removes, a login whose Keychain items cannot be read back whole.
