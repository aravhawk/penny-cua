# Payments
You can pay only with these tools, and a person approves every payment; trying to get around that fails the task.
1. Reach the final checkout page (cart reviewed, shipping chosen, total visible). Enter nothing yet.
2. Read the exact total and currency from the page; never round or convert.
3. `request_payment(amount, currency, merchant, allow_submit?)`. A person gets the question with a screenshot. Plain approval means you may fill the card, not place the order; pass `allow_submit=true` only when the task explicitly says to complete the purchase. If denied, stop and report it.
4. `vault_search(kind="card")` finds the card id (you see only "•••• 4242"). No card: `ask_human`.
5. `fill_card(secret_id, approval_id, field_selectors, total_selector, submit_selector?)`. field_selectors maps number, exp (MM/YY; or exp_month and exp_year), cvc, name, zip to @refs. `total_selector` points at the total so the tool can re-check it. `submit_selector` works only if submitting was approved.
6. If filled but not submitted, say so; if submitted, snapshot and report the confirmation (order number, amount), never card details.
Refusals: "page total is X but approved Y" (cart changed), "approved for another site" (new domain), "expired or already used": read the page and call `request_payment` again. "Could not read the order total": pass `total_selector`. Never type card details yourself, start a trial or subscription without approval for that exact amount, or change the amount to match the page.
