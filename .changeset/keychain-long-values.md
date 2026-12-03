---
"turno-core": patch
"turno-cli": patch
"turno-browser": patch
---

The macOS Keychain store takes values longer than one `security` command line, such as OAuth records with large tokens. `security -i` reads at most 4095 bytes per command, so a longer value was cut short and the login or `secret set` failed. A value whose command would be too long is now stored as several items, `<name>#part:<id>:<n>`, and the item itself points at them with their count and SHA-256; reading checks the hash, and replacing or removing the item removes its parts. Values up to 64 KiB are accepted; short values are stored as before.
