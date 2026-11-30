import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { runExec, type ExecResult } from "./exec.js";

export type PortCheck = { ok: true } | { ok: false; reason: string; holder?: string };

/** A whole number from 1 to 65535 (0 means "any port" to the OS, which is no answer for a tunnel). */
export function parsePort(input: string): { ok: true; port: number } | { ok: false; reason: string } {
  const text = input.trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) return { ok: false, reason: "a port is a whole number from 1 to 65535" };
  return { ok: true, port };
}

/** Whether this machine lets us listen on host:port right now: binds it and lets go again. */
export function checkPort(port: number, host: string): Promise<PortCheck> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      const reason =
        err.code === "EADDRINUSE"
          ? `port ${port} is already in use on ${host}`
          : err.code === "EACCES"
            ? `port ${port} needs elevated privileges: pick one from 1024 up`
            : `port ${port} cannot be used on ${host}: ${err.message}`;
      resolve({ ok: false, reason });
    });
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve({ ok: true })));
  });
}

/** The first free port at or after `from`. */
export async function nextFreePort(from: number, available: (port: number) => Promise<PortCheck>): Promise<number> {
  for (let port = Math.max(from, 1024); port <= 65535; port += 1) if ((await available(port)).ok) return port;
  throw new Error(`no free port found from ${from} up`);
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
