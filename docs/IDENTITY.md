# Logins, 2FA, captchas and payments

The agent never sees a secret. It names a vault entry and a page element; the daemon decrypts the value and types it in. Anything the page echoes back (an `eval` of a password field, a snapshot) is scrubbed by the redacting browser proxy before the agent reads it. The vault format and key handling are in [VAULT.md](VAULT.md).

## Storing secrets

```bash
penny-cua vault init                              # keychain, passphrase or key file
penny-cua vault add login --label GitHub --site github.com
penny-cua vault add totp --label "GitHub 2FA"    # values come from a hidden prompt or --stdin, never argv
penny-cua vault list                              # previews only: ids, kinds, masked hints
```

## Sign in

| Situation | Tools the agent uses |
| --- | --- |
| Saved login | `vault_search`, then `sign_in` or `fill_secret` per field. Refused unless the page host is the entry's site or a subdomain. |
| New account | `generate_secret` creates a password, **saves it to the vault first**, then fills it. |
| TOTP | `fill_totp` types the current code (it waits for a fresh one if fewer than 3 s remain). |
| Email code or magic link | `get_email_code`, `get_email_link`: reads IMAP or Gmail (`email` in the config). |
| SMS, push approval, "Yes it's me", passkey, anything else only a person can do | `ask_human` pauses the task. |

## Human in the loop

`ask_human` takes a typed question: `code`, `approval` (the person does something and answers `done` or `cannot`), `choice`, or `text`. The task moves to `waiting_input` and the question reaches whoever can answer:

* the calling agent, as `waiting_input` in `get_task` / `wait_task`, answered with `answer_question`;
* a person, through Telegram or Discord ([DEPLOYMENT.md](DEPLOYMENT.md#notifications)) or `penny-cua tasks answer <task> <value>`.

An unanswered question times out after `limits.questionTimeoutSec` and the agent gets an error result. A `code` answer is never written to disk.

## Captchas

`solve_captcha` works down a ladder:

1. The agent tries the puzzle itself with a screenshot (`captcha.builtinAttempts` times).
2. A solver service you configure: CapSolver, 2Captcha, Anti-Captcha, or a CapSolver-compatible URL, with your own key and a `captcha.maxSpendUsd` cap. The token is injected into the page.
3. `ask_human`, if `captcha.hitlFallback` is on.

The solver clients follow each service's public API and are tested against mocked HTTP only. Sites that score behaviour (reCAPTCHA v3 or Enterprise, Arkose, full-page Cloudflare challenges) often reject injected tokens, so expect to land on step 3 there. Automate only sites whose terms allow it; that is your responsibility.

## Payments

1. The agent reaches the final order page and calls `request_payment` with the amount, currency and merchant. The task pauses with a `payment` question that carries the amount and a screenshot.
2. On approval the daemon records a single-use approval, valid ten minutes, bound to that amount, currency and merchant host.
3. `fill_card` fills the card from the vault. It refuses without a matching approval, re-reads the page total and refuses if it differs by more than 0.5%, and burns the approval.

Submitting the order is a separate step the task must authorize.
