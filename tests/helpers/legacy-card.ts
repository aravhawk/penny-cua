import { newId } from "../../src/util/ids.js";
import type { FileVault } from "../../src/vault/vault.js";

interface Internals {
  mutate(fn: (draft: { records: Map<string, unknown> }, key: Uint8Array) => Promise<void>): Promise<void>;
  sealRecord(id: string, record: unknown, key: Uint8Array): Promise<unknown>;
}

/** Plants a card record the way an older penny-cua wrote it. The public API refuses to create one now. */
export async function plantLegacyCard(vault: FileVault, fields: Record<string, string>, label = "Visa"): Promise<string> {
  const internals = vault as unknown as Internals;
  const id = newId("sec");
  const now = new Date().toISOString();
  await internals.mutate(async (draft, key) => {
    draft.records.set(id, await internals.sealRecord(id, { kind: "card", label, fields, tags: [], createdAt: now, updatedAt: now }, key));
  });
  return id;
}
