import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

export type AuditOutcome = "ok" | "error" | "denied" | "rate_limited" | "locked_out";

export interface AuditEntry {
  /** Authenticated client name, or "anonymous" before authentication succeeds. */
  client: string;
  ip?: string;
  /** MCP tool name, HTTP route, or auth event (for example "auth.token.create"). */
  action: string;
  taskId?: string;
  outcome: AuditOutcome;
  requestId?: string;
  /** Short non-sensitive detail (prompt hash and length, error code). Truncated; never put secrets here. */
  detail?: string;
}

export interface AuditRecord extends AuditEntry {
  ts: string;
}

const MAX_DETAIL = 200;

/** Fingerprint for user text so the log can correlate requests without storing the content. */
export function describeText(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 12)} len:${text.length}`;
}

/** Append-only JSONL audit log with size-based rotation (audit.log -> audit.log.1 -> ...). */
export class AuditLog {
  private readonly maxBytes: number;
  private readonly keep: number;

  constructor(
    private readonly file: string,
    opts: { maxBytes?: number; keep?: number } = {},
  ) {
    this.maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
    this.keep = opts.keep ?? 3;
  }

  record(entry: AuditEntry): void {
    const record: AuditRecord = { ts: new Date().toISOString(), ...entry };
    if (record.detail !== undefined) record.detail = record.detail.replace(/\s+/g, " ").slice(0, MAX_DETAIL);
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    this.rotateIfNeeded();
    appendFileSync(this.file, JSON.stringify(record) + "\n", { mode: 0o600 });
  }

  /** Last `n` records of the current log file, oldest first. */
  tail(n: number): AuditRecord[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    return lines.slice(-n).flatMap((line) => {
      try {
        return [JSON.parse(line) as AuditRecord];
      } catch {
        return [];
      }
    });
  }

  private rotateIfNeeded(): void {
    if (!existsSync(this.file) || statSync(this.file).size < this.maxBytes) return;
    const oldest = `${this.file}.${this.keep}`;
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`;
      if (existsSync(from)) renameSync(from, `${this.file}.${i + 1}`);
    }
    renameSync(this.file, `${this.file}.1`);
  }
}
