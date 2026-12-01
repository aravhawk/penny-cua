# Threat model

What penny-cua protects, from whom, and what it does not. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Assets

| Asset | Where it lives |
| --- | --- |
| Vault secrets | `vault/vault.json`, encrypted (XChaCha20-Poly1305, Argon2id-wrapped key) |
| Vault master key | OS keychain, a passphrase, or a 0600 key file |
| Browser sessions | `profiles/<name>/`, a normal Chromium profile (not encrypted) |
| MCP bearer tokens | SHA-256 hashes only, `auth/tokens.json` |
| Task transcripts and artifacts | `tasks/`, scrubbed of vault values |
| Link login (payments) | `payments/link-auth.json`, written by `link-cli`; payment scope only |
| Card numbers | Not stored. A one-time Link card exists on disk (0600, private directory) for the moment between fetch and typing |

## Actors and controls

**A remote attacker** who finds the public endpoint needs a 256-bit bearer token. Tokens are per client, scoped, expiring and rotatable; failures are rate limited and lock out the IP and token prefix; bodies and request time are capped; Host and Origin are checked; every call is audited (prompts only as a hash and length). The daemon binds to loopback and is meant to sit behind a tunnel.

**A hostile web page** cannot be told secrets: the agent only holds vault ids, and the fill tools refuse when the page host is not the entry's site. A redacting proxy strips vault values (also base64 and URL-encoded) from every browser tool result, so `eval` cannot read a filled password back. Page text is declared untrusted in the prompt, `allowedDomains` can fence a task, and irreversible steps require a human.

**A misbehaving agent or model** runs with an allow-listed environment (no `PENNY_*`, no vault passphrase, no tokens), in the task directory, under a permission policy that allows computer-use tools and denies shell and writes outside the task directory. Its tools reach the daemon through a loopback RPC with a token valid for that task only.

**A confused or malicious calling agent** is limited by its token's scopes, by budget, step and time caps, by vault tools that return previews and never values (`vault:write` can add, change and delete entries, but nothing reads a value back, and overwriting an existing field needs an explicit `overwrite`), and by payment approval that only Link can give: bound to amount, currency and merchant, single-use and short-lived. A calling agent can cancel a payment but cannot approve one.

**A payment going wrong** is limited by Link's own controls (you approve each request in the Link app; $500 per payment and per day; one-time cards) and by the daemon: it creates the request, reads its `status` rather than an exit code, re-reads the page total (0.5%) before the card is fetched, types only on the approved merchant's host, and cancels the request on any mismatch or failure. The card never goes through the model, a tool result or a log, and is registered with the redactor.

**A local user** meets 0700 directories, 0600 files, and secrets that travel over stdin, never argv or environment variables.

## Residual risks

* The one-time card sits in a 0600 file in a private temp directory for a moment. Malware running as your user could read it in that window; a stolen card is limited to one approved merchant and amount.
* The Link login lets penny-cua create payment requests that you still have to approve. Anyone with your OS account could also create them, but not approve them. `penny-cua payments logout` and revoking the connection in the Link app end it.
* The page-total check is a heuristic unless the agent passes `total_selector`.
* Link and `link-cli` are Stripe's. penny-cua trusts their output and pins the version it installs. This project is not affiliated with Stripe.
* Screenshots are images and cannot be redacted. A page that renders a secret (a "show password" toggle) leaks it to a vision-capable model. Password inputs and vault-filled fields are blurred before every screenshot penny-cua takes.
* A prompt-injected cheap model can still misnavigate. That is why purchases and sends need approval.
* A permission policy is not a sandbox. A general coding agent runs as your OS user; with `allow-all` it can read everything you can. Run penny-cua as a dedicated user or in a container for production.
* An attacker with your OS account can read the profile directory and, with a keychain-held key, ask the keychain for the vault key.
* `vault lock` locks only the CLI process; a running daemon stays unlocked until it restarts.
* Rate-limit and lockout state is in memory and resets on restart.
* Bypassing a site's bot defenses may violate its terms. You are responsible for the sites you automate.

## Hardening checklist

1. One token per caller, with the narrowest scopes. Use `vault:*` scopes only when needed: `vault:write` lets a client replace or delete saved logins.
2. Bind to 127.0.0.1; expose through a tunnel; set `publicUrl` (and `allowedHosts` for any other name). Leave `trustProxy` on `auto` so proxy headers are trusted only from the local tunnel.
3. Run as a dedicated user; keep `permissions: "allow-computer-use"`.
4. Set `limits.budgetUsd`, `limits.dailyBudgetUsd`, `limits.maxSteps`.
5. Back up the vault (`penny-cua vault export`), rotate tokens (`penny-cua token rotate`), skim `auth/audit.log`.
