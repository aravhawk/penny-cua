import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import { EMPTY_USAGE, isTerminal, type ArtifactRef, type Redactor, type Task, type TaskEvent, type TaskEventBody } from "../types.js";
import { newId } from "../util/ids.js";
import { nowIso } from "../util/time.js";
import { readJsonFile, writeFileAtomic, writeJsonFile } from "../util/fs.js";
import { NotFoundError } from "../util/errors.js";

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
   * Writes task.json redacted, except the callback secret, which later webhook deliveries sign with. While the
   * task can still run, a prompt that redaction changed is also kept as written in `execution.json` (0600, like
   * task.json, in the 0700 task directory), so the agent still gets it after a daemon restart; task.json, the
   * API and the CLI only ever see the redacted copy. The file is removed once the task ends.
   */
  save(task: Task): void {
    const dir = this.taskDir(task.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { callbackSecret, ...spec } = task.spec;
    const stored = this.redactor.redactValue({ ...task, spec });
    writeJsonFile(join(dir, "task.json"), callbackSecret ? { ...stored, spec: { ...stored.spec, callbackSecret } } : stored);
    const execution = join(dir, EXECUTION_FILE);
    if (!isTerminal(task.status) && stored.spec.prompt !== task.spec.prompt) writeJsonFile(execution, { prompt: task.spec.prompt });
    else rmSync(execution, { force: true });
  }

  /** The prompt as written for a task that can still run, when redaction changed it in task.json (engine use only). */
  readExecutionPrompt(id: string): string | undefined {
    const prompt = readJsonFile<{ prompt?: unknown }>(join(this.taskDir(id), EXECUTION_FILE), {}).prompt;
    return typeof prompt === "string" ? prompt : undefined;
  }

  readRuntime(id: string): TaskRuntimeState {
    return readJsonFile<TaskRuntimeState>(join(this.taskDir(id), "session.json"), {});
  }

  writeRuntime(id: string, state: TaskRuntimeState): void {
    writeJsonFile(join(this.taskDir(id), "session.json"), state);
  }

  appendEvent(taskId: string, body: TaskEventBody): TaskEvent {
    const seq = this.lastSeq(taskId) + 1;
    const event = this.redactor.redactValue({ ...body, seq, ts: nowIso(), taskId }) as TaskEvent;
    mkdirSync(this.taskDir(taskId), { recursive: true, mode: 0o700 });
    appendFileSync(join(this.taskDir(taskId), "events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    this.seqs.set(taskId, seq);
    return event;
  }

  lastSeq(taskId: string): number {
    const cached = this.seqs.get(taskId);
    if (cached !== undefined) return cached;
    const events = this.readEvents(taskId);
    const seq = events.at(-1)?.seq ?? 0;
    this.seqs.set(taskId, seq);
    return seq;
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
    appendFileSync(join(this.taskDir(taskId), "artifacts", "index.jsonl"), JSON.stringify(ref) + "\n", { mode: 0o600 });
    return ref;
  }

  private resolveInside(taskId: string, relPath: string): string {
    const root = resolve(this.taskDir(taskId));
    const abs = resolve(root, relPath);
    if (abs !== root && !abs.startsWith(root + sep)) throw new Error("path escapes the task directory");
    return abs;
  }
}
