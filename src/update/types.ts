import type { ExecOptions, ExecResult } from "../util/exec.js";
import type { RollbackRecord } from "./state.js";

export type Run = (command: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface UpdateSettings {
  channel: "stable" | "edge";
  /** Exact version (npm) or tag, branch or commit (git) to stay on. */
  pin?: string;
  verify: "auto" | "require";
}

export interface UpdateTarget {
  version: string;
  /** What to install: an npm version, or a git ref. */
  ref: string;
}

export interface UpdateCheck {
  current: string;
  latest?: UpdateTarget;
  available: boolean;
  message: string;
}

export interface PreparedUpdate {
  /** Replace the installed copy with the verified one. Returns what is needed to undo it. */
  swap(): Promise<RollbackRecord>;
  /** Throw away the staged copy. */
  discard(): Promise<void>;
}

export interface Installer {
  kind: "git" | "npm";
  root: string;
  current: string;
  check(): Promise<UpdateCheck>;
  /** Fetch, verify and health-check the target in a staging area without touching the installed copy. */
  prepare(target: UpdateTarget): Promise<PreparedUpdate>;
  restore(record: RollbackRecord): Promise<void>;
}

export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateError";
  }
}
