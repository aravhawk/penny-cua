import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Engine, TaskSpec } from "../types.js";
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

const MAX_BODY = 1_048_576;

/**
 * Local control API for the CLI (`tasks answer|cancel`) over a unix socket in the run directory
 * (mode 0600, so only the daemon's user can use it; no token needed).
 *
 * Routes: `GET /tasks`, `GET /tasks/:id`, `POST /tasks` (a TaskSpec), `POST /tasks/:id/cancel {reason?}`,
 * `POST /tasks/:id/answer {questionId?, value, by?}`, `POST /tasks/:id/message {text}`.
 */
export async function startControlServer(engine: Engine, runDir: string, logger: Logger): Promise<ControlServer> {
  const socket = controlSocketPath(runDir);
  if (existsSync(socket)) unlinkSync(socket);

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
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
  chmodSync(socket, 0o600);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          if (existsSync(socket)) unlinkSync(socket);
          resolve();
        });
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
