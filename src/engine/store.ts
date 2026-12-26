import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import { EMPTY_USAGE, isTerminal, type ArtifactRef, type Redactor, type Task, type TaskEvent, type TaskEventBody } from "../types.js";
import { newId } from "../util/ids.js";
import { nowIso } from "../util/time.js";
import { readJsonFile, writeFileAtomic, writeJsonFile } from "../util/fs.js";
import { NotFoundError } from "../util/errors.js";
import { recordedForms } from "../util/redact.js";

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

/** Tasks saved before usage had turns and actions get zeros for them. */
function readTask(file: string): Task {
  const task = JSON.parse(readFileSync(file, "utf8")) as Task;
  return { ...task, usage: { ...EMPTY_USAGE, ...task.usage } };
}

/** Engine-private per-task state that survives restarts (session id, cost baseline, recovery counter). */
export interface TaskRuntimeState {
  sessionId?: string;
  agent?: string;
  /** Cwd the ACP session was created in (needed to load it again). */
  sessionCwd?: string;
  /** Whether the agent advertised session/load or session/resume. */
  resumable?: boolean;
  /** Cumulative session cost last reported by the agent (USD). */
  sessionCostUsd?: number;
  recoveries?: number;
  /** agent-browser session the task's browser ran in; a task that continues this one reuses it. */
  browserSession?: string;
  /** Page the browser was on when the task stopped, to reopen when a continuation finds a fresh browser. */
  lastUrl?: string;
}

export interface NewArtifact {
  name: string;
  kind: ArtifactRef["kind"];
  mime: string;
  data: Buffer | string;
}

const EXECUTION_FILE = "execution.json";
const TEXT_MIME = /^(text\/|application\/(json|xml|x-ndjson|yaml))/;

/** A crash can leave a complete or partial record without its newline. Keep the next record separate. */
function recordSeparator(file: string): string {
  const size = statSync(file, { throwIfNoEntry: false })?.size;
  if (!size) return "";
  const fd = openSync(file, "r");
  try {
    const byte = Buffer.alloc(1);
    readSync(fd, byte, 0, 1, size - 1);
    return byte[0] === 10 ? "" : "\n";
  } finally {
    closeSync(fd);
  }
}

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "artifact";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80);
  return cleaned || "artifact";
}

/**
 * On-disk task state: `tasks/<id>/task.json`, `events.jsonl`, `artifacts/`, `downloads/`.
 * Everything written is passed through the redactor first; writes are atomic or append-only.
 */
export class TaskStore {
  private readonly seqs = new Map<string, number>();

  constructor(
    private readonly tasksDir: string,
    private readonly redactor: Redactor,
  ) {
    mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
  }

  taskDir(id: string): string {
    return join(this.tasksDir, id);
  }

  ensureDirs(id: string): string {
    const dir = this.taskDir(id);
    for (const sub of ["artifacts", "downloads"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
    return dir;
  }

  loadAll(): Task[] {
    if (!existsSync(this.tasksDir)) return [];
    const tasks: Task[] = [];
    for (const entry of readdirSync(this.tasksDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(this.tasksDir, entry.name, "task.json");
      if (!existsSync(file)) continue;
      try {
        tasks.push(readTask(file));
      } catch {
        continue;
      }
    }
    return tasks.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Task | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const file = join(this.taskDir(id), "task.json");
    return existsSync(file) ? readTask(file) : undefined;
  }

  /**
   * Writes task.json redacted, except the callback secret, which later webhook deliveries sign with.
   *
   * `executionPrompt` is the prompt the agent must get (the task object may hold only the redacted copy after a
   * restart). While the task can still run and that prompt differs from the redacted one, it is kept as written
   * in `execution.json` (0600, like task.json, in the 0700 task directory) together with the redacted form it
   * belongs to; task.json, the API and the CLI only ever see the redacted copy. Writes are ordered so that an
   * interruption at any point is recoverable by {@link recoverExecutionPrompt}: execution.json is written before
   * task.json, and removed only after task.json is written.
   */
  save(task: Task, executionPrompt: string = task.spec.prompt): void {
    const dir = this.taskDir(task.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { callbackSecret, ...spec } = task.spec;
    const stored = this.redactor.redactValue({ ...task, spec });
    const execution = join(dir, EXECUTION_FILE);
    const publicTask = callbackSecret ? { ...stored, spec: { ...stored.spec, callbackSecret } } : stored;
    const keep = !isTerminal(task.status) && executionPrompt !== stored.spec.prompt;
    // The sidecar also carries the task.json it precedes, so a crash before the very first task.json is recoverable.
    // The exact registered values the prompt holds go with it, so a restarted daemon (whose redactor starts empty)
    // can register them before anything the agent says reaches a public field; they cannot be recovered from the
    // redacted text when two are adjacent or one contains the text between markers.
    // Values already recorded and still in the prompt are kept even if this redactor does not know them (yet).
    const recorded = keep && existsSync(execution) ? this.recordedSecrets(execution).filter((v) => executionPrompt.includes(v)) : [];
    const secrets = keep ? [...new Set([...(this.redactor.matches?.(executionPrompt) ?? []), ...recorded])] : [];
    if (keep) writeJsonFile(execution, { prompt: executionPrompt, public: stored.spec.prompt, task: publicTask, secrets });
    writeJsonFile(join(dir, "task.json"), publicTask);
    if (!keep) rmSync(execution, { force: true });
  }

  /**
   * At engine start, before {@link loadAll}: a task directory with execution.json but no task.json is a save cut
   * short before its first task.json. The task.json it carries is written out so the task runs; a sidecar that
   * carries none (or a broken one) is removed, so a raw prompt never sits on disk with no task to own it. A
   * sidecar's atomic-write temporary file (`execution.json.<hex>.tmp`, left when a write died before its rename)
   * is removed everywhere: it holds a raw prompt that nothing reads.
   */
  reconcileOrphans(): void {
    if (!existsSync(this.tasksDir)) return;
    for (const entry of readdirSync(this.tasksDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(this.tasksDir, entry.name);
      for (const file of readdirSync(dir)) if (file.startsWith(`${EXECUTION_FILE}.`) && file.endsWith(".tmp")) rmSync(join(dir, file), { force: true });
      const sidecar = join(dir, EXECUTION_FILE);
      if (existsSync(join(dir, "task.json")) || !existsSync(sidecar)) continue;
      let task: unknown;
      try {
        task = (JSON.parse(readFileSync(sidecar, "utf8")) as { task?: unknown }).task;
      } catch {
        task = undefined;
      }
      const valid = typeof task === "object" && task !== null && (task as Task).id === entry.name && typeof (task as Task).spec?.prompt === "string" && typeof (task as Task).status === "string";
      if (valid && !isTerminal((task as Task).status)) writeJsonFile(join(dir, "task.json"), task);
      else rmSync(sidecar, { force: true });
    }
  }

  /** The registered values recorded with a task's private prompt (engine start only), to register again before it runs. */
  executionSecrets(id: string): string[] {
    return this.recordedSecrets(join(this.taskDir(id), EXECUTION_FILE));
  }

  private recordedSecrets(file: string): string[] {
    let secrets: unknown;
    try {
      secrets = readJsonFile<{ secrets?: unknown }>(file, {}).secrets;
    } catch {
      return [];
    }
    return Array.isArray(secrets) ? secrets.filter((s): s is string => typeof s === "string") : [];
  }

  /**
   * At engine start: the prompt as written for `task` (engine use only, never for views), after reconciling an
   * interrupted {@link save}. A task that has ended loses its execution.json. When execution.json is newer than
   * task.json (the save stopped between the two writes), task.json is brought up to the redacted prompt it
   * recorded. Returns undefined when there is no private copy.
   */
  recoverExecutionPrompt(task: Task): string | undefined {
    const file = join(this.taskDir(task.id), EXECUTION_FILE);
    if (!existsSync(file)) return undefined;
    const record = readJsonFile<{ prompt?: unknown; public?: unknown }>(file, {});
    if (isTerminal(task.status) || typeof record.prompt !== "string") {
      rmSync(file, { force: true });
      return undefined;
    }
    if (typeof record.public === "string" && record.public !== task.spec.prompt) {
      // Register the recorded values before the repair save: a fresh daemon's redactor does not know them yet, and
      // the save redacts task.json and records the sidecar's values from what this redactor matches.
      for (const value of this.recordedSecrets(file)) for (const form of recordedForms(value)) this.redactor.add(form);
      task.spec = { ...task.spec, prompt: record.public };
      this.save(task, record.prompt);
    }
    return record.prompt;
  }

  readRuntime(id: string): TaskRuntimeState {
    return readJsonFile<TaskRuntimeState>(join(this.taskDir(id), "session.json"), {});
  }

  writeRuntime(id: string, state: TaskRuntimeState): void {
    writeJsonFile(join(this.taskDir(id), "session.json"), state);
  }

  appendEvent(taskId: string, body: TaskEventBody): TaskEvent {
    const file = join(this.taskDir(taskId), "events.jsonl");
    const separator = this.seqs.has(taskId) ? "" : recordSeparator(file);
    const seq = this.lastSeq(taskId) + 1;
    const event = this.redactor.redactValue({ ...body, seq, ts: nowIso(), taskId }) as TaskEvent;
    mkdirSync(this.taskDir(taskId), { recursive: true, mode: 0o700 });
    appendFileSync(file, separator + JSON.stringify(event) + "\n", { mode: 0o600 });
    this.seqs.set(taskId, seq);
    return event;
  }

  lastSeq(taskId: string): number {
    const cached = this.seqs.get(taskId);
    if (cached !== undefined) return cached;
    const events = this.readEvents(taskId);
    return events.at(-1)?.seq ?? 0;
  }

  readEvents(taskId: string, afterSeq = 0): TaskEvent[] {
    const file = join(this.taskDir(taskId), "events.jsonl");
    if (!existsSync(file)) return [];
    const out: TaskEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const event = JSON.parse(line) as TaskEvent;
        if (event.seq > afterSeq) out.push(event);
      } catch {
        continue;
      }
    }
    return out;
  }

  listArtifacts(taskId: string): ArtifactRef[] {
    const file = join(this.taskDir(taskId), "artifacts", "index.jsonl");
    if (!existsSync(file)) return [];
    const refs: ArtifactRef[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        refs.push(JSON.parse(line) as ArtifactRef);
      } catch {
        continue;
      }
    }
    return refs;
  }

  saveArtifact(taskId: string, input: NewArtifact): ArtifactRef {
    const raw = typeof input.data === "string" ? Buffer.from(this.redactor.redact(input.data), "utf8") : input.data;
    const bytes = TEXT_MIME.test(input.mime) ? Buffer.from(this.redactor.redact(raw.toString("utf8")), "utf8") : raw;
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error(`artifact "${input.name}" exceeds ${MAX_ARTIFACT_BYTES} bytes`);
    const id = newId("art");
    const path = posix.join("artifacts", `${id}_${safeFileName(input.name)}`);
    writeFileAtomic(join(this.taskDir(taskId), path), bytes);
    return this.addRef(taskId, { id, taskId, name: safeFileName(input.name), kind: input.kind, mime: input.mime, bytes: bytes.length, createdAt: nowIso(), path });
  }

  /** Register a file that already exists inside the task directory (e.g. a download). */
  registerFile(taskId: string, relPath: string, kind: ArtifactRef["kind"], mime: string): ArtifactRef {
    const abs = this.resolveInside(taskId, relPath);
    return this.addRef(taskId, {
      id: newId("art"),
      taskId,
      name: relPath.split("/").pop() ?? relPath,
      kind,
      mime,
      bytes: statSync(abs).size,
      createdAt: nowIso(),
      path: relPath,
    });
  }

  readArtifact(taskId: string, artifactId: string): { ref: ArtifactRef; bytes: Buffer } {
    const ref = this.listArtifacts(taskId).find((r) => r.id === artifactId);
    if (!ref) throw new NotFoundError(`artifact ${artifactId}`);
    return { ref, bytes: readFileSync(this.resolveInside(taskId, ref.path)) };
  }

  private addRef(taskId: string, ref: ArtifactRef): ArtifactRef {
    const file = join(this.taskDir(taskId), "artifacts", "index.jsonl");
    appendFileSync(file, recordSeparator(file) + JSON.stringify(ref) + "\n", { mode: 0o600 });
    return ref;
  }

  private resolveInside(taskId: string, relPath: string): string {
    const root = resolve(this.taskDir(taskId));
    const abs = resolve(root, relPath);
    if (abs !== root && !abs.startsWith(root + sep)) throw new Error("path escapes the task directory");
    return abs;
  }
}
