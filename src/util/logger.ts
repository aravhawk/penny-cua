import type { Redactor } from "../types.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

/** JSON-lines logger on stderr (stdout is reserved for MCP stdio and CLI output). */
export function createLogger(opts: { level?: LogLevel; redactor?: Redactor; bindings?: Record<string, unknown>; sink?: (line: string) => void } = {}): Logger {
  const level = opts.level ?? "info";
  const sink = opts.sink ?? ((line: string) => process.stderr.write(line + "\n"));
  const make = (bindings: Record<string, unknown>): Logger => {
    const emit = (lvl: LogLevel, msg: string, meta?: Record<string, unknown>) => {
      if (ORDER[lvl] < ORDER[level]) return;
      let line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...bindings, ...meta });
      if (opts.redactor) line = opts.redactor.redact(line);
      sink(line);
    };
    return {
      debug: (m, x) => emit("debug", m, x),
      info: (m, x) => emit("info", m, x),
      warn: (m, x) => emit("warn", m, x),
      error: (m, x) => emit("error", m, x),
      child: (b) => make({ ...bindings, ...b }),
    };
  };
  return make(opts.bindings ?? {});
}

export const silentLogger: Logger = createLogger({ level: "error", sink: () => {} });
