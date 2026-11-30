# Contributing

The project uses [pnpm](https://pnpm.io), pinned by `packageManager` in `package.json`; `corepack enable` (bundled with Node) is all the setup it needs.

```bash
pnpm install --frozen-lockfile
pnpm check         # typecheck, eslint, vitest and build: what CI runs
pnpm dev doctor
```

Maintainers: see [docs/RELEASING.md](docs/RELEASING.md) for publishing.

* Node 22+, strict TypeScript, ESM with `.js` import suffixes.
* Tests sit next to the code (`*.test.ts`). Mock the network and the ACP agent (`tests/helpers/mock-acp-agent.ts`); the real-Chromium tests skip themselves when Chromium or agent-browser is missing.
* A tool result, event, log or artifact must never contain a secret value.
* Modules meet at the interfaces in `src/types.ts`; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing them.
* Report vulnerabilities privately ([SECURITY.md](SECURITY.md)).
