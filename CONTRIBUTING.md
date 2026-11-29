# Contributing

```bash
npm ci
npm run check      # eslint, tsc and vitest: what CI runs
npm run dev -- doctor
```

* Node 22+, strict TypeScript, ESM with `.js` import suffixes.
* Tests sit next to the code (`*.test.ts`). Mock the network and the ACP agent (`tests/helpers/mock-acp-agent.ts`); the real-Chromium tests skip themselves when Chromium or agent-browser is missing.
* A tool result, event, log or artifact must never contain a secret value.
* Modules meet at the interfaces in `src/types.ts`; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing them.
* Report vulnerabilities privately ([SECURITY.md](SECURITY.md)).
