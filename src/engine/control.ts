import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { isTerminal, type Answer, type Engine, type Task, type TaskEvent, type TaskSpec } from "../types.js";
import { sleep } from "../util/time.js";
import { TaskStore } from "./store.js";
import { errorMessage, PennyError } from "../util/errors.js";
import { readJsonObject, sendJson as reply } from "../util/http.js";
import type { Logger } from "../util/logger.js";
import { InvalidInputError } from "../util/errors.js";

/** Path of the local control socket the running daemon exposes to the CLI. */
function controlSocketPath(runDir: string): string {
  return join(runDir, "control.sock");
}

export interface ControlServer {
  close(): Promise<void>;
}

export class DaemonNotRunningError extends PennyError {
  constructor() {
    super("penny-cua daemon is not running (no control socket); start it with `penny-cua serve`", "daemon_not_running", 503);
  }
}

/** Another process already runs the engine on this state directory; a second one would re-queue or fail its running tasks. */
export class EngineBusyError extends PennyError {
  constructor(home: string) {
    super(`another penny-cua process (the background service or a serve) is already running tasks from ${home}`, "engine_busy", 409, "Use that one (penny-cua run hands its task to it), or stop it first: penny-cua service status");
  }
}

const MAX_BODY = 1_048_576;

/** True when a live daemon accepts connections on the control socket. */
export function daemonRunning(runDir: string): Promise<boolean> {
  const socket = controlSocketPath(runDir);
  if (!existsSync(socket)) return Promise.resolve(false);
  return probeSocket(socket).then((state) => state === "live");
}

function probeSocket(socket: string): Promise<"live" | "stale" | "unknown"> {
  return new Promise((resolve) => {
    const probe = connect(socket);
    const done = (state: "live" | "stale" | "unknown"): void => {
      probe.destroy();
      resolve(state);
    };
    probe.setTimeout(1000, () => done("unknown"));
    probe.once("connect", () => done("live"));
    probe.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? "stale" : "unknown"));
  });
}

/**
 * Local control API for the CLI (`run`, `tasks answer|cancel`) over a unix socket in the run directory
 * (mode 0600, so only the daemon's user can use it; no token needed). The socket is also the engine's
 * ownership lock: while another live process holds it this throws {@link EngineBusyError}; only a stale one is replaced.
 *
 * Routes: `GET /tasks`, `GET /tasks/:id`, `POST /tasks` (a TaskSpec), `POST /tasks/:id/cancel {reason?}`,
 * `POST /tasks/:id/answer {questionId?, value, by?}`, `POST /tasks/:id/message {text}`.
 */
export async function startControlServer(engine: Engine, runDir: string, logger: Logger): Promise<ControlServer> {
  const socket = controlSocketPath(runDir);
  // On a fresh directory let listen arbitrate. Only remove the stale socket we actually probed.
  const prior = lstatSync(socket, { throwIfNoEntry: false, bigint: true });
  if (prior) {
    if (!prior.isSocket() || (await probeSocket(socket)) !== "stale") throw new EngineBusyError(dirname(runDir));
    // Serialize the identity check and unlink across processes recovering the same socket.
    const claim = `${socket}.recover-${prior.ino}-${prior.ctimeNs}`;
    try {
      mkdirSync(claim, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new EngineBusyError(dirname(runDir));
      throw err;
    }
    try {
      const current = lstatSync(socket, { throwIfNoEntry: false, bigint: true });
      if (current) {
        if (current.dev !== prior.dev || current.ino !== prior.ino || current.ctimeNs !== prior.ctimeNs) throw new EngineBusyError(dirname(runDir));
        unlinkSync(socket);
      }
    } finally {
      rmdirSync(claim);
    }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://control");
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "tasks") return reply(res, 404, { error: { code: "not_found", message: "not found" } });
    const [, id, action] = parts;
    if (!id) {
      if (req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "") || undefined;
        return reply(res, 200, await engine.listTasks({ ...(limit ? { limit } : {}) }));
      }
      if (req.method === "POST") return reply(res, 201, await engine.startTask((await readJsonObject(req, MAX_BODY)) as unknown as TaskSpec, { clientId: "cli" }));
    } else if (!action && req.method === "GET") {
      const task = await engine.getTask(id);
      return task ? reply(res, 200, task) : reply(res, 404, { error: { code: "not_found", message: `task ${id} not found` } });
    } else if (req.method === "POST") {
      const body = await readJsonObject(req, MAX_BODY);
      if (action === "cancel") return reply(res, 200, await engine.cancelTask(id, typeof body["reason"] === "string" ? body["reason"] : "cancelled from the CLI"));
      if (action === "message") {
        await engine.sendMessage(id, String(body["text"] ?? ""), { clientId: "cli" });
        return reply(res, 200, { ok: true });
      }
      if (action === "answer") {
        const task = await engine.getTask(id);
        const questionId = typeof body["questionId"] === "string" ? body["questionId"] : task?.pendingQuestion?.id;
        if (!questionId) throw new InvalidInputError("task has no open question");
        const by = typeof body["by"] === "string" ? body["by"] : "cli";
        return reply(res, 200, await engine.answerQuestion(id, questionId, { value: String(body["value"] ?? ""), by }));
      }
    }
    return reply(res, 404, { error: { code: "not_found", message: "not found" } });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return;
      if (err instanceof PennyError) return reply(res, err.status, { error: { code: err.code, message: err.message } });
      logger.warn("control request failed", { error: errorMessage(err) });
      reply(res, 400, { error: { code: "bad_request", message: errorMessage(err) } });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "EADDRINUSE" ? new EngineBusyError(dirname(runDir)) : err));
    server.listen(socket, () => resolve());
  });
  try {
    chmodSync(socket, 0o600);
  } catch (err) {
    server.close();
    throw err;
  }
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        // Node unlinks its Unix socket on close. The pathname may already belong to a successor.
        server.close(() => resolve());
      }),
  };
}

/** Call the running daemon's control API. Throws {@link DaemonNotRunningError} when nothing listens. */
export function controlRequest<T>(runDir: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<T>((resolve, reject) => {
    const req = request(
      { socketPath: controlSocketPath(runDir), path, method, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const parsed = text ? (JSON.parse(text) as unknown) : undefined;
          if ((res.statusCode ?? 500) >= 400) {
            const error = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
            return reject(new PennyError(error?.message ?? `control API error ${res.statusCode}`, error?.code ?? "internal", res.statusCode ?? 500));
          }
          resolve(parsed as T);
        });
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => reject(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? new DaemonNotRunningError() : err));
    if (payload) req.write(payload);
    req.end();
  });
}

export type DaemonClient = Pick<Engine, "startTask" | "getTask" | "waitTask" | "cancelTask" | "answerQuestion" | "events">;

/** The running daemon seen through its control socket, with events read from the task store on disk. */
export function daemonClient(runDir: string, tasksDir: string, pollMs = 500): DaemonClient {
  const store = new TaskStore(tasksDir, { add: () => undefined, redact: (t: string) => t, redactValue: <T>(v: T) => v });
  const getTask = (id: string): Promise<Task> => controlRequest<Task>(runDir, "GET", `/tasks/${encodeURIComponent(id)}`);
  return {
    startTask: (spec) => controlRequest<Task>(runDir, "POST", "/tasks", spec),
    getTask,
    cancelTask: (id, reason) => controlRequest<Task>(runDir, "POST", `/tasks/${encodeURIComponent(id)}/cancel`, { reason }),
    answerQuestion: (id, questionId, answer: Answer) => controlRequest<Task>(runDir, "POST", `/tasks/${encodeURIComponent(id)}/answer`, { questionId, value: answer.value, by: answer.by ?? "cli" }),
    async waitTask(id, opts = {}) {
      const until = Date.now() + (opts.timeoutMs ?? 30_000);
      for (;;) {
        const task = await getTask(id);
        if (isTerminal(task.status) || (opts.until === "done_or_question" && task.status === "waiting_input") || Date.now() >= until) return task;
        await sleep(pollMs);
      }
    },
    async *events(id, opts = {}): AsyncGenerator<TaskEvent> {
      let seq = opts.afterSeq ?? 0;
      while (!opts.signal?.aborted) {
        for (const event of store.readEvents(id, seq)) {
          seq = event.seq;
          yield event;
          if (event.type === "status" && isTerminal(event.status)) return;
        }
        await sleep(pollMs, opts.signal).catch(() => undefined);
      }
    },
  };
}
