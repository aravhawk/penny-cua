import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "../util/fs.js";

export interface RollbackRecord {
  kind: "git" | "npm";
  /** Install root the record applies to. */
  root: string;
  /** git: the commit to return to. npm: the directory holding the previous copy. */
  previous: string;
  from: string;
  to: string;
}

export interface UpdateState {
  /** Set from the swap until the new version has run healthily for a while. */
  pending?: { record: RollbackRecord; attempts: number };
  /** Kept after a successful update so `penny-cua update --rollback` can undo it. */
  lastRollback?: RollbackRecord;
  lastCheck?: { at: string; latest?: string; message: string };
}

const file = (home: string): string => join(home, "update.json");

export function readUpdateState(home: string): UpdateState {
  if (!existsSync(file(home))) return {};
  try {
    return JSON.parse(readFileSync(file(home), "utf8")) as UpdateState;
  } catch {
    return {};
  }
}

export function writeUpdateState(home: string, state: UpdateState): void {
  writeJsonFile(file(home), state);
}
