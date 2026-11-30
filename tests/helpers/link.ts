import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LinkCli } from "../../src/payments/link-cli.js";

export const FAKE_CARD = { number: "4000009990001984", cvc: "737", exp_month: "7", exp_year: "2030", billing_address: { name: "Alice Smith", line1: "1 Main St", postal_code: "90210" } };
export const FAKE_BINARY = join(dirname(fileURLToPath(import.meta.url)), "fake-link-cli.mjs");

export interface FakeLink {
  dir: string;
  cli: LinkCli;
  authFile: string;
  state(): Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  patch(update: Record<string, unknown>): void;
  calls(): Array<{ args: string[]; authFile?: string; update?: string }>;
  callsTo(...prefix: string[]): string[][];
  cleanup(): void;
}

/** A LinkCli wired to tests/helpers/fake-link-cli.mjs. Authenticated by default. */
export function makeFakeLink(initial: Record<string, unknown> = {}, opts: { test?: boolean; session?: boolean; authFile?: string } = {}): FakeLink {
  const dir = mkdtempSync(join(tmpdir(), "penny-fakelink-"));
  const stateFile = join(dir, "state.json");
  const authFile = opts.authFile ?? join(dir, "home", "link-auth.json");
  writeFileSync(stateFile, JSON.stringify({ authenticated: true, card: FAKE_CARD, ...initial }));
  chmodSync(FAKE_BINARY, 0o755);
  if (opts.session !== false) {
    mkdirSync(dirname(authFile), { recursive: true });
    writeFileSync(authFile, "{}");
  }
  const cli = new LinkCli({ binary: FAKE_BINARY, authFile, env: { ...process.env, FAKE_LINK_STATE: stateFile }, ...(opts.test ? { test: true } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (): Record<string, any> => JSON.parse(readFileSync(stateFile, "utf8"));
  return {
    dir,
    cli,
    authFile,
    state,
    patch: (update) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...update })),
    calls: () => state()["calls"] ?? [],
    callsTo: (...prefix) => (state()["calls"] ?? []).map((c: { args: string[] }) => c.args).filter((a: string[]) => prefix.every((p, i) => a[i] === p)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
