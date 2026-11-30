import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "../util/fs.js";

/** What the daemon records about its HTTP/MCP listener, so `doctor` and `service status` can tell "running" from "running but not listening". */
export interface HttpState {
  pid: number;
  state: "listening" | "failed";
  host: string;
  port: number;
  error?: string;
  at: string;
}

export const httpStateFile = (runDir: string): string => join(runDir, "http.json");

export function writeHttpState(runDir: string, state: Omit<HttpState, "pid" | "at">): void {
  writeJsonFile(httpStateFile(runDir), { ...state, pid: process.pid, at: new Date().toISOString() } satisfies HttpState);
}

export function clearHttpState(runDir: string): void {
  rmSync(httpStateFile(runDir), { force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The recorded listener state, or undefined when there is none or the process that wrote it is gone. */
export function readHttpState(runDir: string): HttpState | undefined {
  const file = httpStateFile(runDir);
  if (!existsSync(file)) return undefined;
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as HttpState;
    return alive(state.pid) ? state : undefined;
  } catch {
    return undefined;
  }
}
