import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { runExec, type ExecResult } from "./exec.js";

/** True when nothing holds host:port, tried the way the server will: by listening on it. */
export function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (err: NodeJS.ErrnoException) => resolve(err.code !== "EADDRINUSE" && err.code !== "EACCES"));
    probe.listen({ host, port }, () => probe.close(() => resolve(true)));
  });
}

/** The first port at or after `from` that is free, or undefined when none of the next `tries` are. */
export async function nextFreePort(host: string, from: number, isFree: (host: string, port: number) => Promise<boolean> = isPortFree, tries = 50): Promise<number | undefined> {
  for (let port = from + 1; port <= Math.min(65535, from + tries); port++) if (await isFree(host, port)) return port;
  return undefined;
}

function commandOf(pid: number): string | undefined {
  try {
    const [command, script] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return [command, script].filter(Boolean).join(" ").slice(0, 100) || undefined;
  } catch {
    return undefined;
  }
}

/** Who is listening on a TCP port, as "node /home/pi/cc-mcp/dist/index.js (pid 812)". Undefined when it cannot be told (another user's process, no ss or lsof). */
export async function portHolder(port: number, exec: (command: string, args: string[]) => Promise<ExecResult> = (c, a) => runExec(c, a, { timeoutMs: 3000 })): Promise<string | undefined> {
  const ss = await exec("ss", ["-H", "-ltnp", `sport = :${port}`]);
  const fromSs = /users:\(\("([^"]+)",pid=(\d+)/.exec(ss.stdout);
  let pid = fromSs?.[2] ? Number(fromSs[2]) : undefined;
  let name = fromSs?.[1];
  if (!pid) {
    const lsof = await exec("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
    const found = /^p(\d+)$/m.exec(lsof.stdout);
    pid = found?.[1] ? Number(found[1]) : undefined;
    name = /^c(.+)$/m.exec(lsof.stdout)?.[1];
  }
  if (!pid) return undefined;
  return `${commandOf(pid) ?? name ?? "a process"} (pid ${pid})`;
}
