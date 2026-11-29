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
