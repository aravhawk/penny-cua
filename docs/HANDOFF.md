# Handing tasks to penny-cua

Any host that can use an MCP server can hand off work. Connect it first: [SERVER.md](SERVER.md#client-configuration) has configs for Claude Code, Cursor, Claude connectors, `mcp-remote` and curl. Hosts such as Hark or Grok Bot take the same two shapes: a URL plus an `Authorization: Bearer` header, or a command (`npx -y penny-cua serve --stdio`). Look in your host's MCP settings for where the entry goes.

## The loop

1. `start_task` with a self-contained goal, the start URL if known, and an `outputSchema` if you want structured data. Pass `wait` (seconds) to long-poll in the same call.
2. Keep the returned `id`. While queued or running, call `wait_task` with that `task_id`, including after a wait times out. Check every response, including the first, for `waiting_input`.
3. On `waiting_input`, relay `needs_answer.prompt` to the user. Call `answer_question` once with `task_id` from `id`, `question_id` from `needs_answer.question_id` and the answer as `value`. Resume waiting on the same task. Never guess or log codes. A `payment` question carries an approval link: show it to the user, who approves in the Link app. Your answer cannot approve a payment; `approved` only asks penny-cua to re-check Link and `denied` cancels it. Answer `denied` if the user did not agree to that exact amount and merchant.
4. At a terminal status, check `result.outcome` before reporting success. A `succeeded` task can be partial. Read `result.summary` and `result.data` and use `get_artifacts` for screenshots and downloads. Report `usage.cost_usd` with `usage.cost_source` (`agent`, `estimated` or `unknown`). Unknown cost does not imply a free run.

`send_message` steers a running task and `cancel_task` stops one.

## Telling the caller when to delegate

```text
You have a computer-use delegate, "penny-cua" (MCP). Use it for anything that needs a real browser or desktop:
logging in, filling forms, pages that need JavaScript, downloads, checking a dashboard.
- start_task with a self-contained goal. Refer to stored logins by name ("the GitHub login"); never put passwords in the prompt.
- wait_task until it finishes. On waiting_input, relay needs_answer.prompt and call answer_question with task_id from id, question_id from needs_answer.question_id and the user’s value. Resume waiting.
- Payments are approved by the user in the Link app. Answer `denied` to any payment question the user did not agree to (exact amount and merchant).
```

## Webhooks instead of polling

Set `callbackUrl` on `start_task` (or `callbacks.url` in the config). penny-cua POSTs `{event, task}` when a task finishes or needs input. With `callbacks.secret` set the delivery is signed: `X-Penny-Signature: sha256=<hex>` is the HMAC-SHA256 of `<X-Penny-Timestamp>.<raw body>`. Reject old timestamps; `verifySignature` in `src/engine/webhook.ts` is a reference implementation. Callback URLs must be https (or loopback) and may not resolve to private addresses unless listed in `callbacks.allowedHosts`.
