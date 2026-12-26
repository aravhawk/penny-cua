import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { InvalidInputError, PennyError } from "../util/errors.js";
import { runExec, type ExecResult } from "../util/exec.js";
import { selfCommand } from "../util/self.js";
import { readHttpState } from "./http-state.js";
import { LAUNCHD_LABEL, SERVICE_NAME, launchdPlist, systemdUnit, type UnitSpec } from "./unit.js";

export type Exec = (command: string, args: string[]) => Promise<ExecResult>;

export interface ServiceContext {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  exec: Exec;
  node: string;
  /** Built CLI entry (dist/cli/main.js). */
  cli: string;
  path: string;
  /** State directory (`~/.penny-cua`), where the launchd log lives. */
  stateDir: string;
  /** Environment to pin in the unit when the state or config location is not the default. */
  env: Record<string, string>;
  /** Listen address, for the health probe. */
  server: { host: string; port: number };
  fetch?: typeof fetch;
  /** How long `installService` waits for the HTTP server to come up before reporting. Default 8000. */
  readyTimeoutMs?: number;
}

export interface ServiceStatus {
  supported: boolean;
  installed: boolean;
  running: boolean;
  enabled: boolean;
  pid?: number;
  healthy?: boolean;
  /** Why the service runs without its HTTP/MCP server (for example the port is taken); tasks from the CLI still work. */
  httpError?: string;
  /** Linux: whether the service keeps running with no login session. */
  linger?: boolean;
  unitFile: string;
  detail: string;
}

export interface InstallResult {
  unitFile: string;
  running: boolean;
  /** Set when the service started but its HTTP/MCP server did not. */
  httpError?: string;
  notes: string[];
}

/**
 * Secrets for the daemon (PENNY_CUA_VAULT_PASSPHRASE, notifier tokens) from <home>/service.env, in KEY=value form.
 * Read by `serve` itself so it works the same under systemd, launchd or a hand-run process; variables already set win.
 * Returns the names it set, and a warning when the file is readable by other users.
 */
export function loadServiceEnv(home: string, env: NodeJS.ProcessEnv = process.env): { loaded: string[]; warning?: string } {
  const file = join(home, "service.env");
  if (!existsSync(file)) return { loaded: [] };
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(parseEnv(readFileSync(file, "utf8")))) {
    if (env[key] !== undefined) continue;
    env[key] = value;
    loaded.push(key);
  }
  const open = process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0;
  return { loaded, ...(open ? { warning: `${file} is readable by other users; run chmod 600 ${file}` } : {}) };
}

/** systemctl --user needs the user's bus, which SSH sessions often lack. */
function userBusEnv(uid: number): NodeJS.ProcessEnv {
  const runtime = process.env["XDG_RUNTIME_DIR"] ?? `/run/user/${uid}`;
  return { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: process.env["DBUS_SESSION_BUS_ADDRESS"] ?? `unix:path=${runtime}/bus` };
}

export function defaultServiceContext(opts: { stateDir: string; server: { host: string; port: number }; env?: Record<string, string> }): ServiceContext {
  const self = selfCommand();
  const cli = self.args.at(-1) ?? "";
  if (!cli.endsWith("main.js")) {
    throw new PennyError("The service needs the built CLI, but penny-cua is running from source", "service_unbuilt", 400, "Run pnpm build, then start penny-cua from dist (pnpm link --global, or node dist/cli/main.js).");
  }
  const uid = process.getuid?.() ?? 0;
  const env = userBusEnv(uid);
  return {
    platform: platform(),
    home: homedir(),
    uid,
    user: userInfo().username,
    exec: (command, args) => runExec(command, args, { env }),
    node: self.command,
    cli,
    path: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    stateDir: opts.stateDir,
    env: opts.env ?? {},
    server: opts.server,
  };
}

const unitPath = (ctx: ServiceContext): string =>
  ctx.platform === "darwin" ? join(ctx.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) : join(ctx.home, ".config", "systemd", "user", `${SERVICE_NAME}.service`);
const logFile = (ctx: ServiceContext): string => join(ctx.stateDir, "logs", "service.log");
const guiDomain = (ctx: ServiceContext): string => `gui/${ctx.uid}`;

function requireSupported(ctx: ServiceContext): void {
  if (ctx.platform !== "linux" && ctx.platform !== "darwin") {
    throw new PennyError(`Background services are not supported on ${ctx.platform}`, "service_unsupported", 400, "Run penny-cua serve under your own process manager.");
  }
}

function fail(what: string, res: ExecResult, hint?: string): never {
  throw new PennyError(`${what}: ${(res.stderr || res.stdout).trim().split("\n")[0] || `exit code ${res.code}`}`, "service_command_failed", 500, hint);
}

function unitSpec(ctx: ServiceContext, headed: boolean): UnitSpec {
  return { node: ctx.node, cli: ctx.cli, serveArgs: [headed ? "--headed" : "--headless"], path: ctx.path, home: ctx.home, env: { ...ctx.env, PENNY_CUA_SERVICE: "1" }, logFile: logFile(ctx) };
}

async function lingerEnabled(ctx: ServiceContext): Promise<boolean> {
  const res = await ctx.exec("loginctl", ["show-user", ctx.user, "--property=Linger", "--value"]);
  return res.code === 0 && res.stdout.trim() === "yes";
}

/** Health of the HTTP listener: the daemon's own report when it wrote one, else a request to /healthz. */
async function httpHealth(ctx: ServiceContext): Promise<{ healthy: boolean; httpError?: string }> {
  const state = readHttpState(join(ctx.stateDir, "run"));
  if (state?.state === "failed") return { healthy: false, httpError: state.error ?? "the HTTP server did not start" };
  return { healthy: await isHealthy(ctx) };
}

async function isHealthy(ctx: ServiceContext): Promise<boolean> {
  const host = ctx.server.host === "0.0.0.0" || ctx.server.host === "::" ? "127.0.0.1" : ctx.server.host;
  try {
    const res = await (ctx.fetch ?? fetch)(`http://${host.includes(":") ? `[${host}]` : host}:${ctx.server.port}/healthz`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Write the unit, start it now and on every boot. `headed` lets browser tasks use a desktop session when one exists. */
export async function installService(ctx: ServiceContext, opts: { headed?: boolean } = {}): Promise<InstallResult> {
  requireSupported(ctx);
  const file = unitPath(ctx);
  const notes: string[] = [];
  const spec = unitSpec(ctx, opts.headed === true);
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(dirname(logFile(ctx)), { recursive: true, mode: 0o700 });
  writeFileSync(file, ctx.platform === "darwin" ? launchdPlist(spec) : systemdUnit(spec), { mode: 0o644 });

  if (ctx.platform === "darwin") {
    await ctx.exec("launchctl", ["bootout", `${guiDomain(ctx)}/${LAUNCHD_LABEL}`]);
    const boot = await ctx.exec("launchctl", ["bootstrap", guiDomain(ctx), file]);
    if (boot.code !== 0) fail("launchctl bootstrap failed", boot, "Log in to the Mac desktop (launchd agents need a GUI login session), then retry.");
    await ctx.exec("launchctl", ["enable", `${guiDomain(ctx)}/${LAUNCHD_LABEL}`]);
    notes.push("Starts at login. Enable automatic login in System Settings to survive reboots unattended.");
  } else {
    const reload = await ctx.exec("systemctl", ["--user", "daemon-reload"]);
    if (reload.code !== 0) fail("systemctl --user failed", reload, "Log in through a normal session (or run 'loginctl enable-linger' as root for this user) so the user systemd instance is running.");
    const enable = await ctx.exec("systemctl", ["--user", "enable", SERVICE_NAME]);
    if (enable.code !== 0) fail("could not enable the service", enable);
    const start = await ctx.exec("systemctl", ["--user", "restart", SERVICE_NAME]);
    if (start.code !== 0) fail("could not start the service", start, "penny-cua service logs");
    if (!(await lingerEnabled(ctx))) {
      const linger = await ctx.exec("loginctl", ["enable-linger", ctx.user]);
      notes.push(linger.code === 0 ? "Enabled lingering: the service starts at boot and keeps running after you log out." : `The service stops when you log out and does not start at boot until you run: sudo loginctl enable-linger ${ctx.user}`);
    }
  }
  let status = await serviceStatus(ctx);
  for (const deadline = Date.now() + (ctx.readyTimeoutMs ?? 8000); status.running && !status.healthy && !status.httpError && Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    status = await serviceStatus(ctx);
  }
  return { unitFile: file, running: status.running, ...(status.httpError ? { httpError: status.httpError } : {}), notes };
}

export async function uninstallService(ctx: ServiceContext): Promise<{ removed: boolean }> {
  requireSupported(ctx);
  const file = unitPath(ctx);
  if (!existsSync(file)) return { removed: false };
  if (ctx.platform === "darwin") {
    const stop = await ctx.exec("launchctl", ["bootout", `${guiDomain(ctx)}/${LAUNCHD_LABEL}`]);
    // An installed plist can already be unloaded (no such process or service).
    if (stop.code !== 0 && stop.code !== 3 && stop.code !== 113) fail("launchctl bootout failed", stop);
  } else {
    const stop = await ctx.exec("systemctl", ["--user", "disable", "--now", SERVICE_NAME]);
    if (stop.code !== 0) fail("could not stop and disable the service", stop);
  }
  rmSync(file, { force: true });
  if (ctx.platform === "linux") {
    const reload = await ctx.exec("systemctl", ["--user", "daemon-reload"]);
    if (reload.code !== 0) fail("unit removed but systemd reload failed", reload, "Run systemctl --user daemon-reload.");
  }
  return { removed: true };
}

const runningDetail = (healthy: boolean, httpError: string | undefined): string =>
  httpError ? `running, but its HTTP server is not listening: ${httpError}` : healthy ? "running" : "running but not answering health checks yet";

export async function serviceStatus(ctx: ServiceContext): Promise<ServiceStatus> {
  const unitFile = unitPath(ctx);
  const supported = ctx.platform === "linux" || ctx.platform === "darwin";
  const base: ServiceStatus = { supported, installed: existsSync(unitFile), running: false, enabled: false, unitFile, detail: "" };
  if (!supported) return { ...base, detail: `not supported on ${ctx.platform}` };
  if (!base.installed) return { ...base, detail: "not installed (penny-cua service install)" };

  if (ctx.platform === "darwin") {
    const res = await ctx.exec("launchctl", ["print", `${guiDomain(ctx)}/${LAUNCHD_LABEL}`]);
    if (res.code !== 0) return { ...base, detail: "installed but not loaded (penny-cua service install)" };
    const running = /state = running/.test(res.stdout);
    const pid = Number(/\bpid = (\d+)/.exec(res.stdout)?.[1]);
    const { healthy, httpError } = running ? await httpHealth(ctx) : { healthy: false };
    return { ...base, enabled: true, running, ...(pid ? { pid } : {}), healthy, ...(httpError ? { httpError } : {}), detail: running ? runningDetail(healthy, httpError) : "loaded but not running" };
  }

  const res = await ctx.exec("systemctl", ["--user", "show", SERVICE_NAME, "--property=ActiveState,SubState,MainPID,UnitFileState,NRestarts"]);
  const props = Object.fromEntries(res.stdout.split("\n").map((line) => line.split("=") as [string, string]).filter(([key]) => key));
  const running = props["ActiveState"] === "active";
  const pid = Number(props["MainPID"]);
  const { healthy, httpError } = running ? await httpHealth(ctx) : { healthy: false };
  const restarts = Number(props["NRestarts"] ?? 0);
  return {
    ...base,
    enabled: props["UnitFileState"] === "enabled",
    running,
    ...(pid ? { pid } : {}),
    healthy,
    ...(httpError ? { httpError } : {}),
    linger: await lingerEnabled(ctx),
    detail: running ? runningDetail(healthy, httpError) : `${props["ActiveState"] ?? "unknown"} (${props["SubState"] ?? "?"})${restarts ? `, restarted ${restarts}x` : ""}`,
  };
}

export async function restartService(ctx: ServiceContext): Promise<void> {
  requireSupported(ctx);
  const res =
    ctx.platform === "darwin"
      ? await ctx.exec("launchctl", ["kickstart", "-k", `${guiDomain(ctx)}/${LAUNCHD_LABEL}`])
      : await ctx.exec("systemctl", ["--user", "restart", SERVICE_NAME]);
  if (res.code !== 0) fail("could not restart the service", res, "Is it installed? Run: penny-cua service install");
}

/** The command that prints (and optionally follows) the service log; the CLI runs it with inherited stdio. */
export function logsCommand(ctx: ServiceContext, opts: { follow?: boolean; lines?: number }): { command: string; args: string[] } {
  requireSupported(ctx);
  const n = opts.lines ?? 100;
  if (!Number.isInteger(n) || n < 0) throw new InvalidInputError("--lines must be a non-negative integer");
  const lines = String(n);
  if (ctx.platform === "darwin") return { command: "tail", args: ["-n", lines, ...(opts.follow ? ["-f"] : []), logFile(ctx)] };
  return { command: "journalctl", args: ["--user", "-u", SERVICE_NAME, "-n", lines, "--no-pager", ...(opts.follow ? ["-f"] : [])] };
}
