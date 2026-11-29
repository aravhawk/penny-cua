export class PennyError extends Error {
  constructor(
    message: string,
    readonly code: string = "internal",
    readonly status: number = 500,
    /** What the user can do about it; the CLI prints it under the message. */
    readonly hint?: string,
  ) {
    super(message);
    this.name = "PennyError";
  }
}

export class NotFoundError extends PennyError {
  constructor(what: string) {
    super(`${what} not found`, "not_found", 404);
  }
}

export class InvalidInputError extends PennyError {
  constructor(message: string) {
    super(message, "invalid_input", 400);
  }
}

export class ConflictError extends PennyError {
  constructor(message: string) {
    super(message, "conflict", 409);
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Short message and, when there is one, what the user can do about it. */
export function explainError(err: unknown): { message: string; fix?: string } {
  if (err instanceof PennyError) return { message: err.message, ...(err.hint ? { fix: err.hint } : {}) };
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EADDRINUSE") return { message: "the server port is already in use", fix: "penny-cua service status (a copy may already be running), or set server.port in the config." };
  if (code === "EACCES") return { message: errorMessage(err), fix: "Check the permissions of the path in the message, or of the penny-cua state directory." };
  if (code === "ENOENT" && /spawn /.test(errorMessage(err))) return { message: `could not start ${/spawn (\S+)/.exec(errorMessage(err))?.[1] ?? "a program"}: it is not installed or not on PATH`, fix: "Run penny-cua doctor to see what is missing." };
  return { message: errorMessage(err) };
}
