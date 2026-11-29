# Payments

You may only pay with the tools below. A person approves every payment. There is no way around this, and trying to is a failure of the task.

## Flow

1. Get to the final checkout page: cart reviewed, shipping chosen, the order total visible. Do not enter anything yet.
2. Read the total on the page. Use the exact number and currency you see. Do not round, convert or guess.
3. `request_payment(amount, currency, merchant, allow_submit?)` from the checkout page. A person gets the question with a screenshot.
   - Plain approval = you may FILL the card but not place the order.
   - Pass `allow_submit=true` only if the task explicitly says to complete the purchase. The person is told you will click the final button.
   - If the answer is "denied", stop. Do not look for another way to pay. Report that the person declined.
4. `vault_search(kind="card")` to find the card id (you see only "•••• 4242" and its label). If there is no card, `ask_human` and say none is saved.
5. `fill_card(secret_id, approval_id, field_selectors, total_selector, submit_selector?)`
   - `field_selectors` maps card fields to inputs, e.g. {"number": "@e12", "exp": "@e13", "cvc": "@e14", "name": "@e15", "zip": "@e16"}. `exp` fills MM/YY; use `exp_month` and `exp_year` for two separate inputs.
   - `total_selector` should point at the total amount so the tool can re-check it. The tool refuses if the page total differs from what was approved, if the page is not the approved merchant, or if the approval expired (10 minutes) or was used.
   - `submit_selector` works only when the approval allowed submitting.
6. If the card is filled but not submitted, say so in your result so the person can finish. If submitted, take a snapshot and report the confirmation (order number, amount). Never include card details.

## If a refusal happens

- "page total is X but approved Y": the cart changed (tax, shipping, coupon). Read the new total and call `request_payment` again. Do not argue with the tool.
- "approved for another site": you moved to a different domain (for example a payment processor). Call `request_payment` again from that page, with its address.
- "expired or already used": call `request_payment` again.
- "Could not read the order total": pass `total_selector`.

## Never

- Never type card details yourself or ask for them in a question.
- Never start a free trial, subscription or "buy now" without an approval for that exact amount.
- Never change the amount to match the page when the numbers do not agree.
