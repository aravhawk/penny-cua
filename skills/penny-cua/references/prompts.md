# Task prompt patterns

A good prompt has a goal, a start point, a "done when" line, the output to return and the boundaries. Add `budgetUsd` and `allowedDomains` every time.

## Extract data

```json
start_task({
  "prompt": "Find the three cheapest nonstop flights from SFO to JFK on 2026-12-18 for 1 adult in economy. Return airline, departure time, arrival time and total price in USD. Done when the results are sorted by price. Do not select or book a flight.",
  "startUrl": "https://www.google.com/travel/flights",
  "allowedDomains": ["google.com"],
  "outputSchema": { "type": "object", "properties": { "flights": { "type": "array", "maxItems": 3, "items": { "type": "object", "properties": { "airline": { "type": "string" }, "departs": { "type": "string" }, "arrives": { "type": "string" }, "priceUsd": { "type": "number" } }, "required": ["airline", "departs", "arrives", "priceUsd"] } } }, "required": ["flights"] },
  "budgetUsd": 0.2,
  "wait": 90
})
```

## Fill a form, stop before submitting

```json
start_task({
  "prompt": "Fill the contact form with name Ada Lovelace, email ada@example.com, topic Billing and message 'Please send the November invoice as PDF.'. Do not press Send. Done when every field is filled; take a screenshot of the filled form.",
  "startUrl": "https://example.com/contact",
  "allowedDomains": ["example.com"],
  "budgetUsd": 0.1
})
```

Review the screenshot from `get_artifacts`. Then send it with `resumeFrom` set to that task id, or with `send_message` while it still runs:

```json
start_task({ "prompt": "Press Send on the contact form and return the confirmation text.", "resumeFrom": "task_k3j9x0a1b2c3", "budgetUsd": 0.05, "wait": 60 })
```

## Log in with 2FA

```json
start_task({
  "prompt": "Sign in to the AWS console with the vault login labelled 'AWS root'. If it asks for an MFA code, use the vault TOTP labelled 'AWS MFA'. Open Billing and return the month-to-date total in USD. Read only.",
  "startUrl": "https://console.aws.amazon.com/",
  "allowedDomains": ["aws.amazon.com", "amazon.com"],
  "outputSchema": { "type": "object", "properties": { "monthToDateUsd": { "type": "number" } }, "required": ["monthToDateUsd"] },
  "budgetUsd": 0.3,
  "wait": 90
})
```

- TOTP codes come from the vault, and email codes and links come from the configured mailbox.
- An SMS code or a push approval pauses the task with a `code` or `approval` question. Ask the user and relay their answer.
- Use a stable `profile` (for example `"profile": "aws"`) so later tasks reuse the session cookies.

## Download a file

```json
start_task({
  "prompt": "Sign in with the vault login labelled 'Comcast'. Download the latest statement PDF. Done when the PDF is saved as an artifact. Return the statement date and amount due.",
  "startUrl": "https://www.xfinity.com/",
  "allowedDomains": ["xfinity.com", "comcast.net"],
  "outputSchema": { "type": "object", "properties": { "statementDate": { "type": "string" }, "amountDue": { "type": "string" } }, "required": ["statementDate", "amountDue"] },
  "budgetUsd": 0.25
})
```

Then call `get_artifacts` and read the PDF through its `resource_uri`.

## Buy something (Link approval)

Only do this when the user asked for this purchase. Give the exact item, quantity, shipping choice and maximum price:

```json
start_task({
  "prompt": "Add 1 x 'Anker 735 Charger (65W)' to the cart, choose standard shipping to the saved address and go to checkout. Pay with Link. Complete the purchase only if the total is at most 60.00 USD; otherwise stop and report the total. Return the order number.",
  "startUrl": "https://www.amazon.com/",
  "allowedDomains": ["amazon.com"],
  "budgetUsd": 0.4,
  "wait": 90
})
```

- Without "complete the purchase" in the prompt, the agent fills the card but does not place the order.
- The task pauses with a `payment` question. Show the user the amount, merchant and `approvalUrl`, and let them approve in the Link app.
- Answer `denied` to anything they did not agree to.

## Anti-patterns

- "Log in with password hunter2" puts a secret in the prompt. Store it in the vault instead.
- "Research everything about X" has no end state, so it burns the budget.
- "Do it like last time" means nothing to the agent. It sees only this prompt, unless you pass `resumeFrom`.
- Several unrelated goals in one task. Split them.
