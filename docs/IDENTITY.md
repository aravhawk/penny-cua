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

An unanswered question times out after `limits.questionTimeoutSec` (4 h by default) and the agent gets an error result. A `code` answer is never written to disk.

## Captchas

`solve_captcha` works down a ladder:

1. The agent tries the puzzle itself with a screenshot (`captcha.builtinAttempts` times).
2. A solver service you configure: CapSolver, 2Captcha, Anti-Captcha, or a CapSolver-compatible URL, with your own key and a `captcha.maxSpendUsd` cap. The token is injected into the page.
3. `ask_human`, if `captcha.hitlFallback` is on.

The solver clients follow each service's public API and are tested against mocked HTTP only. Sites that score behaviour (reCAPTCHA v3 or Enterprise, Arkose, full-page Cloudflare challenges) often reject injected tokens, so expect to land on step 3 there. Automate only sites whose terms allow it; that is your responsibility.

## Payments

penny-cua stores no card numbers. Payments use one-time cards from [Link](https://link.com) by Stripe via [`@stripe/link-cli`](https://github.com/stripe/link-cli) (MIT). penny-cua does not bundle or fork it: `penny-cua payments setup` runs `npm install` for it in `~/.penny-cua/payments/link` (or uses a `link-cli` on your PATH, or `payments.linkCli`). penny-cua has no affiliation with Stripe.

**Setup.** `penny-cua payments setup` runs `link-cli auth login --client-name penny-cua --no-financial-insights`, so penny-cua gets payment access only and cannot read your balances or transactions. It prints the verification URL and the phrase to match, then polls until you confirm in the Link app. The login lives in `~/.penny-cua/payments/link-auth.json`, apart from any `link-cli` login you use yourself. `doctor` shows the login and the spend limits left. `penny-cua payments logout` removes it.

**Checkout.** The daemon runs the flow; the model only supplies facts.

1. The agent reaches the final order page and calls `request_payment(amount, currency, merchant, line_items?, allow_submit?)`.
2. penny-cua checks your Link account (US or Canada, verified, the amount against your per-payment and daily limits), then runs `spend-request create` with the merchant name, the page's real origin as the merchant URL, the amount in minor units, line items and a total, a 100+ character context it writes from those facts, and `--request-approval`.
3. The task pauses with a typed `payment` question: amount, merchant, a screenshot and the Link approval link. It goes to the calling agent over MCP and to Telegram or Discord. Approve in the Link app.
4. penny-cua polls `spend-request retrieve` and reads the `status` field. A zero exit code is not approval and a chat reply is not approval; only `approved` from Link is. Replying `denied` cancels the request. `requires_action` steps that resume on their own are waited out; ones that need you are shown with Link's message and URL. Denied, expired, failed and canceled end the payment. After 30 minutes (`payments.approvalTimeoutSec`) it is cancelled.
5. The agent gets a single-use `approval_id` valid for ten minutes and calls `fill_payment_card`. penny-cua re-reads the page total and refuses if it differs from the approved amount by more than 0.5% (or the currency differs), then runs `spend-request retrieve --include card --output-file` into a fresh 0700 directory, reads the 0600 file in daemon code, registers the number and CVC with the redactor, types them with the same checked-selector path as `fill_secret`, and deletes the directory. A mismatch, a browser failure or an unused approval cancels the Link request.

Submitting the order is a separate permission (`allow_submit`) shown in the same approval.

**Limits and failures.** Link allows $500 per payment and $500 a day (more per month), one-time cards, US and Canadian accounts. penny-cua checks them first and says which one was hit; anything Link itself rejects is passed on as "Link said: ...". It never retries a submission without reading the status first. `payments.reportOutcomes` (off by default) tells Link whether a payment worked or was blocked, with the domain and outcome only. `payments.test` creates testmode requests: Link returns test cards and nothing is charged. Test mode also accepts an http checkout.

**Not built.** Link Pay Token checkouts and Shared Payment Tokens for HTTP 402 (`mpp pay`) are not implemented. Only the card flow is, and it is tested against a fake `link-cli`, not a live Link account.

**Old cards.** Earlier versions could save a card in the vault. Those records are refused everywhere (`fill_secret`, `vault_search`, MCP, `vault add card`) and `vault import` skips them. `penny-cua vault list` points them out and `penny-cua vault remove-cards` deletes them.
