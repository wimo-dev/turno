---
"turno-browser": minor
---

Passkeys can leave the vault, by your hand only.

- `vault passkey export <id> <site> (--label <label> | --all) --format bitwarden|keepassxc --to <path>` writes a site's passkeys for a password manager. `bitwarden` writes Bitwarden's password-protected JSON export, one login item per passkey (Bitwarden signs in only with an item's first passkey) with the site's username and origins, and the site's password with `--with-password`. The password is asked twice with a hidden prompt, or read from the first line of stdin with `--password-stdin`; a run with neither a terminal nor `--password-stdin` is refused. `keepassxc` writes one `.passkey` file per passkey, in the clear, so it needs `--plaintext` or a yes on the terminal. Files are written with mode 600 and never over an existing file, revoked passkeys are left out unless named with `--label`, a policy with `"passkey"` disabled refuses the export, and the command prints only paths and labels. No MCP tool exports a passkey.
- `vault passkey import --format bitwarden` reads Bitwarden's password-protected export too (`--password-stdin`, or a hidden prompt). An account-restricted export is still refused, with what to export instead.
- `export --with-vault` puts the identity's vault in the sealed session export: each site's username, password, TOTP secret and passkeys, with the passkeys' sign counts and revoked state. It warns before the passphrase that the file and its passphrase together sign in to every site in it, and counts the sites and passkeys. `import` restores the vault into the target machine's secret store and lists the sites restored, replaced and left out; `--dry-run` lists the sites.
- After either export both copies of a passkey sign in. Some sites watch the sign count and may flag a clone when the two copies diverge; the docs say to remove the vault's copy once a passkey has moved.
- API 1.18: `vaultExportPasskeys`, `exportSession({ withVault })`, and what `importSession` restored of the vault.
