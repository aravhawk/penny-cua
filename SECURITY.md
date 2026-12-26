# Security policy

penny-cua drives a real browser, holds logins and can be exposed to the internet, so please report problems privately.

**Never report a security vulnerability in a public GitHub issue or a public pull request.**

## Reporting

Use either private channel:

* GitHub Private Vulnerability Reporting: https://github.com/aravhawk/penny-cua/security/advisories/new
* Email: security@aravjain.dev

Include the penny-cua version, the platform and the steps to reproduce. Leave real passwords, tokens and card numbers out of the report.

Expect an acknowledgement within 72 hours. Reporters are credited unless they prefer not to be.

## Supported versions

The latest published minor release of [penny-cua on npm](https://www.npmjs.com/package/penny-cua).

## Scope

Anything that exposes a vault value to the agent, a log, an event, an artifact or the network; bypasses token auth, scopes, lockout or payment approval; or escapes the task directory or permission policy. Weaknesses in third-party agents, models, Chromium, agent-browser or agent-desktop belong upstream.

The assets, actors, controls and known residual risks are in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).
