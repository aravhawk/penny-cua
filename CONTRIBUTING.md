# Contributing

Participation is covered by the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately ([SECURITY.md](SECURITY.md)), never in a public issue or pull request. Bugs and feature requests go in [GitHub issues](https://github.com/aravhawk/penny-cua/issues).

## Setup

Install Node 26+ and [pnpm](https://pnpm.io/installation). The `packageManager` field in `package.json` pins the pnpm version.

```bash
git clone https://github.com/aravhawk/penny-cua.git
cd penny-cua
pnpm install --frozen-lockfile
pnpm dev doctor    # runs the CLI from source
```

`doctor` exits 1 until Chromium or Chrome and a logged-in agent are available. You need neither to run the tests.

## Checks

```bash
pnpm check         # typecheck, lint, tests and build
```

The parts, for quicker iteration:

```bash
pnpm typecheck
pnpm lint
pnpm test                                    # or pnpm test:watch
pnpm exec vitest run src/config/load.test.ts # one file
pnpm build
```

CI runs lint, typecheck, tests and build on Linux (x64 and arm64) and macOS, then checks the package contents (`pnpm pack --dry-run`) and audits dependencies (`pnpm audit --audit-level moderate`).

## Code

* Strict TypeScript, ESM with `.js` import suffixes.
* Tests sit next to the code (`*.test.ts`). Mock the network and the ACP agent (`tests/helpers/mock-acp-agent.ts`); the real-Chromium tests skip themselves when Chromium or agent-browser is missing.
* A tool result, event, log or artifact must never contain a secret value.
* Modules meet at the interfaces in `src/types.ts`; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing them.
* `tests/skills/skills.test.ts` fails when [skills/](skills) names a tool, command, flag or config key that does not exist, so update the skills with the code.

## Pull requests

Branch from `main` and fill in the pull request template: what changed and why, and how you tested it.

Maintainers: see [docs/RELEASING.md](docs/RELEASING.md) for publishing.
