# Logins, accounts and 2FA

You never see passwords, card numbers or one-time-code seeds. You ask tools to type them for you. Tools return only a short status. If a tool refuses, believe it: do not try to get around it.

## Signing in

1. Open the site's login page. Take a snapshot to get the input @refs.
2. `vault_search` (no arguments searches the current site). You get ids, labels and masked hints, never values.
3. If one login matches: `sign_in` with `site`, `username_selector`, `password_selector`, `submit_selector`. For a two-step login (username page, then password page) use `fill_secret` for each field instead: `fill_secret(secret_id, "username", selector)`, click Next, then `fill_secret(secret_id, "password", selector, submit=true)`.
4. If several logins match, pick by label and pass `secret_id`.
5. If nothing matches: do NOT guess a password. Create an account (below) if the task allows it, otherwise `ask_human` and say which site you cannot enter.

A refusal like "belongs to X but the page is Y" means you are on the wrong site (or a look-alike). Go back, check the address bar, and stop if it is not the real site.

## Creating an account

1. Fill the non-secret fields (name, birthday) yourself.
2. `generate_secret(label, username, selector, confirm_selector)` FIRST. It saves a strong password to the vault before typing it, so it can never be lost. It returns only an id.
3. Fill the email/username with plain typing if it is not secret, then submit.
4. If the site rejects the password (symbols not allowed, length), call `generate_secret` again with `symbols=false` or a different `length`.
5. After the account exists, `save_login(secret_id, username=...)` if you did not pass the username earlier.

Never invent a password and type it yourself. Never put a password in your final answer.

## Verification emails and 2FA: try in this order

1. Authenticator code, if the saved login has a totp field: `fill_totp(secret_id, selector, submit=true)`.
2. Code or link sent by email: `get_email_code(from, subject_contains)` or `get_email_link(...)`. It waits up to 45 seconds. Request the email on the site first, then call the tool. Type a returned code with normal typing; open a returned link in the browser.
3. If the tool says no email connector is configured, or nothing arrived: `ask_human` with kind "code" and a prompt that names the site and where the code was sent ("the SMS code for Acme sent to your phone ending 42").

## Things only a person can do: ask, don't loop

Use `ask_human` for SMS codes, phone-app approvals ("tap Yes"), passkeys / security keys, biometric prompts, a password the vault does not have, and any step that says "confirm it is you". Use kind "approval" for "do this on your phone, then answer done". Ask once, clearly, then wait. Never ask a person for a password or card number in the question text.

## Rules

- Do not type a secret with your own typing tools. Only use the tools above.
- Do not paste secrets into notes, summaries or the final result.
- Codes from email are short-lived: use them right away.
