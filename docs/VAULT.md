# Vault and identity tools

penny-cua keeps passwords, TOTP seeds and API keys in a local encrypted vault. The cheap agent that drives the browser never sees a stored value: it calls tools that type the secret for it. This document describes the file format, what the vault does and does not protect against, how the master key is held on each OS, and how to back up and restore it.

## Format (version 1)

The vault is one JSON file, `vault/vault.json` under `$PENNY_CUA_HOME` (default `~/.penny-cua`), mode 0600, written atomically (temp file + rename). Before each write the previous file is copied to `vault.json.bak` (one rolling backup, also 0600).

```json
{
  "version": 1,
  "protection": "passphrase",
  "kdf": { "alg": "argon2id", "salt": "<b64>", "opslimit": 3, "memlimit": 67108864 },
  "wrappedKey": { "nonce": "<b64>", "ciphertext": "<b64>" },
  "manifest": { "nonce": "<b64>", "ciphertext": "<b64>" },
  "records": [ { "id": "sec_k3j9x0a1b2c3", "nonce": "<b64>", "ciphertext": "<b64>" } ],
  "createdAt": "…", "updatedAt": "…"
}
```

- A random 256-bit **data key** encrypts everything. It is stored only as `wrappedKey`, encrypted with a **key-encryption key** (KEK).
- The KEK comes from one of three **protection** methods:
  - `passphrase`: Argon2id (libsodium `crypto_pwhash`, 64 MiB and 3 passes by default, about 0.3 s on a Raspberry Pi 5; tune with `--kdf-passes` and `--kdf-mem-mib`). The salt and cost live in the header, so changing the defaults never breaks old vaults.
  - `keychain`: a random 256-bit master key held by the OS keychain; the header holds only a random reference (`keyRef`).
  - `keyfile`: the same random key in `vault/vault-<keyRef>.key` (0600). A fallback for headless machines without a secret service; it prints a loud warning because anyone who can read the directory can decrypt the vault.
- Every record is XChaCha20-Poly1305 with a fresh 192-bit random nonce. The **associated data** is the record id, so ciphertexts cannot be swapped between ids. The wrapped key's associated data is the protection method, keyRef and KDF parameters, so a header cannot be downgraded.
- Record contents (kind, label, site, fields, tags, timestamps) are all inside the ciphertext. The file reveals only the number of records, their random ids, and the header.
- The **manifest** is an encrypted list of record ids with a SHA-256 of each sealed record plus a revision counter. It detects deleted, added, duplicated and rolled-back individual records. Any failed authentication raises `vault_corrupt` naming the record; nothing is silently skipped.
- Format changes go through `MIGRATIONS` in `src/vault/format.ts` (keyed by the version they upgrade from). Files from a newer penny-cua are refused with `vault_unsupported_version`.

## Unlocking

1. `PENNY_CUA_VAULT_PASSPHRASE` or `PENNY_CUA_VAULT_PASSPHRASE_FILE` (first line, trailing newline stripped) for passphrase vaults on servers. The ACP agent process never inherits these variables.
2. The OS keychain for keychain vaults.
3. The key file for keyfile vaults.
4. For the CLI only: a hidden prompt (raw-mode TTY, no echo) or one line from piped stdin.

`penny-cua setup` handles a vault under the background service: it can write the passphrase to `service.env` (mode 600, after checking it opens the vault) or switch the vault to a key file, and `penny-cua doctor` reports a service that has no way to open its vault.

The daemon calls `createVault({ file })`, which never prompts: a locked vault fails fast with an error that says which variable to set. Operations unlock lazily; `lock()` zeroes the data key. Decrypted records are never cached: each operation decrypts what it needs and wipes the plaintext buffer. JavaScript strings cannot be wiped, so values still live until garbage collection.

## Keychain behaviour per OS

| OS | Backend | How the key moves |
| --- | --- | --- |
| macOS | `security` (login keychain), service `penny-cua` | Stored through `security -i` with the command on **stdin**; read with `find-generic-password -w`. Verified by read-back. Only exercised against a fake in CI. |
| Linux | `secret-tool` (GNOME Keyring, KWallet) | `secret-tool store` with the secret on **stdin**; `lookup` writes it to stdout. Needs a running Secret Service and D-Bus session; probed with a harmless lookup, so a headless box falls back to passphrase or key file. |
| Windows | none | Use a passphrase (set the env var for the daemon) or a key file. |
| Raspberry Pi OS | as Linux | Desktop images with GNOME Keyring work; Lite images do not, so use a passphrase file (`chmod 600`) or key file. |

The secret never appears in argv on any platform. A vault copied to another machine cannot be opened with the keychain method (the key stayed behind): use `vault export` and `vault import`.

## Threat model

Protects against: someone who copies `vault.json` (laptop theft, backups, cloud sync), tampering with the file, the AI agent (or a prompt injection in a web page) asking for secrets, secrets leaking through transcripts, logs, artifacts, webhooks or MCP responses (every plaintext is registered with the redactor, agent tool output is redacted again before it is returned, and the MCP vault tools return previews only).

Does **not** protect against: malware or another process running as you, root on the machine, a memory dump of a running daemon, a weak passphrase (Argon2id slows guessing but cannot save "password1"), a keyfile vault whose directory is readable, or someone with the unlocked machine at the keyboard. A rolled-back **whole file** (an older but valid vault.json) is not detectable.

Agent-facing safeguards:

- `fill_secret`, `fill_totp` and `sign_in` refuse when the page host is not the secret's saved site (or a subdomain), which stops look-alike phishing pages.
- Selectors are checked to be real, enabled text inputs before anything is typed (CSS selectors only; `@refs` are validated by the driver).
- TOTP seeds cannot be typed with `fill_secret`.
- The vault does not store cards. A card record saved by an older version is refused by every tool; `penny-cua vault remove-cards` deletes it. Payments go through Stripe Link and need a person's approval in the Link app ([IDENTITY.md](IDENTITY.md#payments)).
- Email codes and links are returned to the agent in clear text because they are short-lived and low value. The mailbox credentials stay inside the daemon.
- The redactor ignores values shorter than 4 characters (3-digit CVCs); those are never returned by any tool anyway.

## Backup and restore

- `vault.json.bak` is the file as it was before the latest write. If `vault.json` is damaged, stop penny-cua and copy it back.
- `penny-cua vault export backup.json` writes a portable, encrypted export under its own passphrase (Argon2id + XChaCha20-Poly1305). Store it anywhere. `penny-cua vault import backup.json` merges it into the current vault (`--overwrite` replaces records with the same id). This is also how you move a keychain vault to a new machine: `init` there, then `import`.
- Changing the passphrase (`penny-cua vault passwd`) re-wraps the data key; records are untouched and the old passphrase stops working. `vault passwd --method keychain|keyfile|passphrase` switches protection. The new key is stored before the header changes and the old one deleted afterwards, so a crash cannot lock you out. Old backups still open with the old passphrase.

## CLI summary

```
penny-cua vault init [--method auto|keychain|passphrase|keyfile]
penny-cua vault add <kind> --label L [--site host] [--stdin | prompts hidden]
penny-cua vault list [--site host] [--kind k] [--json]      # masked previews only
penny-cua vault show <id> [--reveal field]                   # TTY confirmation, audited on stderr
penny-cua vault remove <id> | generate | totp <id> | passwd | export <file> | import <file> | status | lock
```

Secrets are never accepted as flags unless you pass `--insecure-argv` with `--set name=value` (they would show up in `ps` and shell history).

## Managing the vault over MCP

A calling agent can set up and maintain credentials without the CLI. The tools work on the same `vault.json` as the CLI and the identity tools, so an entry added over MCP is listed by `penny-cua vault list` and typed by `fill_secret`, and the other way round.

| Tool | Scope | Arguments | Returns |
| --- | --- | --- | --- |
| `vault_list` | `vault:read` | `query?`, `kind?`, `site?` | `{count, entries: Preview[]}` (`truncated` past 200) |
| `vault_show` | `vault:read` | `id` | `{entry: Preview}` |
| `vault_add` | `vault:write` | `kind`, `label`, `site?`, `fields?`, `tags?`, `generate?`, `overwrite?` | `{added}` or, with `overwrite`, `{replaced}`; `generated: [field]` when generate was used |
| `vault_update` | `vault:write` | `id`, `label?`, `site?`, `tags?`, `fields?`, `remove_fields?`, `generate?`, `overwrite?`, `replace_fields?` | `{updated, fields_set, fields_removed}` |
| `vault_remove` | `vault:write` | `id` | `{removed: true, id, kind, label}` or `{removed: false, id, reason: "not_found"}` |

A Preview is `{id, kind, label, site?, fields: [names], hints, tags, createdAt, updatedAt}`, the same object `vault list --json` prints. `hints` holds masked forms only (`username: "a***@example.com"`, `service`, `issuer`); passwords, keys, notes and TOTP seeds have no hint.

Create versus overwrite:

- `vault_add` refuses with `vault_conflict` (409) when an entry with the same kind, label (case-insensitive) and site exists, naming its id. `overwrite: true` replaces that entry in place: same id and `createdAt`, every field, the label, site and tags replaced. If several entries match (the CLI allows duplicates), it refuses and asks for `vault_update` by id.
- `vault_update` adds new fields freely. Changing a field that already has a value refuses with `vault_conflict` unless `overwrite: true`. `remove_fields` deletes named fields (an absent name is `vault_not_found`), and `replace_fields: true` keeps only the fields given. An empty value is never accepted, so nothing is deleted by accident. The entry must keep its kind's required field, and the kind itself cannot change.
- `generate` (`{field?: "password", length?: 8-128, symbols?: true}`) fills one field with a value made on the server, so a new or rotated password never passes through the calling agent. Rotating an existing field needs `overwrite: true`. Seeds (`totp`, `seed`) and public fields (`url`, `issuer`, `service`) cannot be generated.
- `vault_remove` of an unknown id changes nothing (the file and `vault.json.bak` stay as they are), so retries are safe. It can delete card records saved by older versions; every other tool treats them as absent or refuses them.

Security:

- No tool returns a stored value. Values sent in `fields`, and generated ones, are registered with the daemon's redactor before the vault sees them, so logs and error messages are scrubbed. The audit log records the entry id and field names only.
- Ids must match `[A-Za-z0-9_-]{1,64}`, field names `[a-z][a-z0-9_]{0,63}`, and values 1-8192 characters. Labels and tags refuse control characters and bidi overrides, so they cannot spoof terminal output. A site must reduce to a hostname or IP address (no paths, wildcards, credentials or `..`), and the error never echoes the input. The vault's own rules (fields allowed per kind, valid base32 TOTP seeds) apply as for the CLI.
- Writes go through the same encrypted record format, manifest, 0600 atomic writes and `.bak` copy as every other write, and the tools run one at a time per vault so a conflict check cannot interleave with another write.
- The daemon never prompts. A locked vault is opened the way the identity tools open it (`PENNY_CUA_VAULT_PASSPHRASE[_FILE]`, keychain or key file); if that fails the tools return `vault_locked` (423), and before `penny-cua vault init` they return `vault_not_initialized` (404).
- Values in `fields` still travel through the calling agent and its conversation log. Prefer `generate`, or `penny-cua vault add` on the host for secrets that already exist, and give `vault:write` only to clients that need it.

## Identity tools

| Tool | Purpose |
| --- | --- |
| `vault_search` | masked previews by site/query/kind |
| `fill_secret` / `fill_totp` | type a field or the current 2FA code (waits if fewer than 3 s remain) |
| `generate_secret` / `save_login` | create and store a strong password before using it; edit login metadata |
| `sign_in` | username + password (+ code) for a site in one call |
| `get_email_code` / `get_email_link` | poll IMAP or Gmail (`config.email`) for codes and magic links |
| `solve_captcha` | detect, guide the agent, paid provider with spend cap, then a person |
| `request_payment` / `fill_payment_card` | Link approval, then a one-time card typed by the daemon (no vault involved) |

**Captcha providers** (`config.captcha.providers`: capsolver, 2captcha, anticaptcha, custom CapSolver-compatible URL) are implemented from each service's public JSON API and tested against mocked HTTP only; they have not been run against the live services. Token injection works for sites that read the response field or use a callback; reCAPTCHA v3/Enterprise, Arkose, and Cloudflare full-page challenges frequently reject injected tokens.
