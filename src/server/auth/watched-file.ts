import { statSync } from "node:fs";
import { readJsonFile, writeJsonFile } from "../../util/fs.js";

/**
 * JSON state file shared between the daemon and the CLI. Every read re-checks the file identity
 * (inode, mtime, size) so edits by another process are picked up; every update re-reads first and
 * writes atomically, so interleaved writers lose at most a concurrent in-flight update, never the file.
 */
export class WatchedJsonFile<T> {
  private cached: T | undefined;
  private stamp = "";

  constructor(
    private readonly file: string,
    private readonly parse: (raw: unknown) => T,
    private readonly empty: () => T,
  ) {}

  read(): T {
    const stamp = this.currentStamp();
    if (this.cached === undefined || stamp !== this.stamp) {
      this.cached = stamp === "" ? this.empty() : this.parse(readJsonFile<unknown>(this.file, undefined));
      this.stamp = stamp;
    }
    return this.cached;
  }

  /** Re-read, apply `fn` to a private copy, persist and return `fn`'s result. */
  update<R>(fn: (draft: T) => R): R {
    const draft = structuredClone(this.read());
    const result = fn(draft);
    writeJsonFile(this.file, draft);
    this.cached = draft;
    this.stamp = this.currentStamp();
    return result;
  }

  private currentStamp(): string {
    try {
      const st = statSync(this.file);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  }
}
