import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface SelfCommand {
  command: string;
  args: string[];
}

function tsxLoader(): string[] {
  try {
    const require = createRequire(import.meta.url);
    return ["--import", pathToFileURL(join(dirname(require.resolve("tsx/package.json")), "dist", "esm", "index.mjs")).href];
  } catch {
    return [...process.execArgv];
  }
}

/**
 * How to re-invoke this CLI as a child process (used for the stdio MCP relays handed to ACP agents).
 * Works from dist/ (node dist/cli/main.js) and from source (via an absolute tsx loader URL, so the
 * child resolves it regardless of its working directory).
 */
export function selfCommand(extraArgs: string[] = []): SelfCommand {
  const js = fileURLToPath(new URL("../cli/main.js", import.meta.url));
  if (existsSync(js)) return { command: process.execPath, args: [js, ...extraArgs] };
  const ts = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
  return { command: process.execPath, args: [...tsxLoader(), ts, ...extraArgs] };
}
