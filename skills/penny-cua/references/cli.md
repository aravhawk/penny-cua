# Driving penny-cua from the CLI

Use the CLI when you have a shell on the penny-cua host but no MCP connection. If the background service runs, `penny-cua run` hands the task to it and follows it. Otherwise it runs the task in-process.

## One task, unattended

```bash
penny-cua run --json --no-interactive \
  --url https://news.ycombinator.com --allow-domain news.ycombinator.com \
  --budget 0.10 --max-steps 30 --schema /tmp/hn.schema.json \
  "Return the titles and points of the top 3 stories. Done when you have read the front page." \
  > /tmp/hn.json
echo "exit $?"
```

- `--json` prints the whole final task (status, result, usage) on stdout. Without it you get `result.summary` and `result.data`.
- `--no-interactive` never prompts. A question is printed to stderr with the exact answer command, unless `-q` hides progress. Never use `-q` together with `--no-interactive` on a task that may ask something.
- The exit code is 0 for `succeeded`, 1 for any other end state, and 2 when the task could not start. `succeeded` can still mean `result.outcome` is `partial`.
- Other flags:
  - `-u, --url`: start page
  - `-p, --profile`: browser profile
  - `--timeout <sec>`: wall-clock cap
  - `--budget <usd>`: spend cap
  - `--max-steps <n>`: tool-call cap
  - `--allow-domain`: allowed domain, repeatable
  - `--schema <file>`: JSON Schema file for the result
  - `--resume <taskId>`: continue an earlier task's session
  - `--off-peak`: defer to an off-peak window
  - `-a, --agent` and `-m, --model`: agent preset and model
  - `--headless`, `--headed`, `--no-desktop`: display and desktop control

## Tasks that may ask questions

Run in the background, watch stderr, answer from another command:

```bash
penny-cua run --json --no-interactive "Sign in with the vault login labelled GitHub and list my open pull requests" > /tmp/out.json 2> /tmp/progress.log &
grep -A1 '  ? ' /tmp/progress.log        # "  ? <question>" then "    answer with: penny-cua tasks answer <task> <question> <value>"
penny-cua tasks answer task_k3j9x0a1b2c3 481920 --question q_8f2
```

The first line of `progress.log` is `task <id> (agent <name>)`. The answer rules are the same as over MCP: `code` and `text` take text, `choice` takes an option, `approval` takes `done` or `cannot`, and `payment` takes `approved` or `denied`, where only the Link app approves.

## Inspect and control

```bash
penny-cua tasks list --status running waiting_input --json
penny-cua tasks get task_k3j9x0a1b2c3 --json
penny-cua tasks logs task_k3j9x0a1b2c3 --follow
penny-cua tasks artifacts task_k3j9x0a1b2c3                    # list
penny-cua tasks artifacts task_k3j9x0a1b2c3 --save art_123 --out ./page.png
penny-cua tasks cancel task_k3j9x0a1b2c3 --reason "wrong account"
```

`tasks cancel` and `tasks answer` need a running engine: the service, a `penny-cua serve`, or the `penny-cua run` that owns the task. The other `tasks` commands read the task store on disk.

## Credentials

Never pass secrets on the command line. The user adds them on the host with hidden prompts:

```bash
penny-cua vault add login --label GitHub --site github.com
penny-cua vault add totp --label "GitHub 2FA"
penny-cua vault list
```

Then refer to the label in the task prompt.
