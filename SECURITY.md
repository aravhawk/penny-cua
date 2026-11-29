# Security policy

penny-cua drives a real browser, holds logins and can be exposed to the internet, so please report problems privately.

**Reporting.** Use GitHub's private vulnerability reporting (Security tab, "Report a vulnerability") on https://github.com/aravhawk/penny-cua, or email aravjainbhs@gmail.com. Expect an acknowledgement within 72 hours. Reporters are credited unless they prefer not to be.

**Supported versions.** The latest published minor release.

**Scope.** Anything that exposes a vault value to the agent, a log, an event, an artifact or the network; bypasses token auth, scopes, lockout or payment approval; or escapes the task directory or permission policy. Weaknesses in third-party agents, models, Chromium, agent-browser or agent-desktop belong upstream.

The assets, actors, controls and known residual risks are in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).
