import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { arch, platform, totalmem } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { chromeVersion, findChrome, resolveAgentBrowser, resolveAgentDesktop } from "../browser/binary.js";
import { resolveBrowserMode } from "../browser/display.js";
import { formatIssue, type ConfigIssue } from "../config/load.js";
import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import { detectDesktop } from "../desktop/detect.js";
import { readHttpState } from "../service/http-state.js";
import type { ServiceStatus } from "../service/manager.js";
import { checkPort as probePort, nextFreePort, portHolder, type PortCheck } from "../util/port.js";
import { createLinkCli } from "../payments/factory.js";
import { describeLimits } from "../payments/setup.js";
import type { LinkCli } from "../payments/link-cli.js";
import { errorMessage } from "../util/errors.js";
import { readUpdateState } from "../update/state.js";
import { detectInstall } from "../update/updater.js";
import { VERSION } from "../version.js";

type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorContext {
  config: Config;
  paths: Paths;
  configFile?: string;
  /** Keys of the config file that were ignored because they are invalid (from a lenient load). */
  configIssues?: ConfigIssue[];
  /** Reads the background service state; omitted where services are not supported. */
  serviceStatus?: () => Promise<ServiceStatus>;
  /** Replaces the link-cli wrapper built from config.payments. */
  link?: LinkCli;
  /** Spawn the configured ACP agent and run initialize + session/new (needs network/auth, slower). */
  probeAgent?: boolean;
}

const ok = (id: string, title: string, detail: string): CheckResult => ({ id, title, status: "pass", detail });
const warn = (id: string, title: string, detail: string, fix?: string): CheckResult => ({ id, title, status: "warn", detail, fix });
const fail = (id: string, title: string, detail: string, fix?: string): CheckResult => ({ id, title, status: "fail", detail, fix });
const info = (id: string, title: string, detail: string): CheckResult => ({ id, title, status: "info", detail });

function version(command: string, args: string[]): string | undefined {
  const res = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return undefined;
  return (res.stdout || res.stderr).trim().split("\n")[0];
}

function raspberryPiModel(): string | undefined {
  try {
    return readFileSync("/proc/device-tree/model", "utf8").replace(/\0/g, "").trim();
  } catch {
    return undefined;
  }
}

export function checkRuntime(): CheckResult[] {
  const results: CheckResult[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  results.push(major >= 26 ? ok("node", "Node.js", `v${process.versions.node}`) : fail("node", "Node.js", `v${process.versions.node} (need >= 26)`, "Install Node 26+ (https://nodejs.org or nvm)."));
  const pi = raspberryPiModel();
  const memGb = (totalmem() / 1024 ** 3).toFixed(1);
  results.push(info("platform", "Platform", `${platform()} ${arch()}, ${memGb} GB RAM${pi ? `, ${pi}` : ""}`));
  if (platform() === "linux" && arch() === "arm64" && Number(memGb) < 3.5) {
    results.push(warn("memory", "Memory", `${memGb} GB: Chromium plus an agent is tight below 4 GB.`, "Use a Pi 5 with 8 GB, enable zram, and keep limits.maxConcurrent=1."));
  }
  if (platform() === "win32") results.push(fail("os", "Operating system", "Windows is not supported.", "Use WSL2, Linux or macOS."));
  return results;
}

export function checkBrowser(config: Config): CheckResult[] {
  const results: CheckResult[] = [];
  const ab = resolveAgentBrowser();
  if (!ab) results.push(fail("agent-browser", "agent-browser", "not found", "npm i -g agent-browser (or reinstall penny-cua)."));
  else results.push(ok("agent-browser", "agent-browser", `${version(ab.command, [...ab.args, "--version"]) ?? "installed"} (${ab.source})`));
  const chrome = findChrome(config);
  if (!chrome) {
    const fix = platform() === "linux" && arch() === "arm64" ? "sudo apt install chromium (Google ships no arm64 Linux Chrome), or set browser.executablePath." : "Install Chrome or Chromium, or set browser.executablePath.";
    results.push(fail("chrome", "Chromium/Chrome", "not found", fix));
  } else {
    results.push(ok("chrome", "Chromium/Chrome", `${chromeVersion(chrome) ?? "found"} at ${chrome}`));
  }
  return results;
}

async function checkDisplay(config: Config): Promise<CheckResult[]> {
  const mode = await resolveBrowserMode(config.browser.headless);
  const setting = config.browser.headless === "auto" ? "auto" : config.browser.headless ? "headless" : "window preferred";
  return [(mode.fellBack ? warn : ok)("display", "Browser mode", `${mode.reason} [browser.headless: ${setting}]`, mode.fellBack ? "Set browser.headless to \"auto\" or true, or log in to the desktop session." : undefined)];
}

function checkDesktop(config: Config): CheckResult[] {
  const bin = resolveAgentDesktop(config);
  const caps = detectDesktop(config);
  if (!bin) return [info("agent-desktop", "agent-desktop", "not installed (optional, browser tasks are unaffected)")];
  if (!caps.available) return [warn("agent-desktop", "agent-desktop", caps.notes.join(" "), "Run penny-cua inside the graphical session so AT-SPI is reachable.")];
  const detail = `${caps.session}: semantic actions ${caps.semanticActions ? "yes" : "no"}, pointer input ${caps.pointerInput ? "yes" : "no"}`;
  const status = caps.session === "wayland" ? warn("agent-desktop", "agent-desktop", `${detail}. ${caps.notes[0] ?? ""}`) : ok("agent-desktop", "agent-desktop", detail);
  return [status];
}

function checkState(paths: Paths, configFile?: string, configIssues: ConfigIssue[] = []): CheckResult[] {
  const results: CheckResult[] = [];
  results.push(info("home", "State directory", paths.home));
  if (existsSync(paths.home)) {
    const mode = statSync(paths.home).mode & 0o077;
    results.push(mode === 0 ? ok("perms", "State permissions", "private (0700)") : warn("perms", "State permissions", "state directory is accessible by other users", `chmod 700 ${paths.home}`));
    try {
      accessSync(paths.home, constants.W_OK);
    } catch {
      results.push(fail("writable", "State directory", "not writable"));
    }
  } else {
    results.push(info("home-missing", "State directory", "will be created on first run"));
  }
  if (configIssues.length > 0) {
    for (const issue of configIssues) results.push(fail("config", "Config", `${formatIssue(issue)} (ignored; the default is used)`, `Run penny-cua setup to fix it, or edit ${configFile ?? "the config file"}`));
  } else results.push(configFile ? ok("config", "Config", configFile) : info("config", "Config", "no config file, using defaults (agent: command-code)"));
  results.push(existsSync(paths.vaultFile) ? ok("vault", "Vault", "initialized") : info("vault", "Vault", "not initialized: run `penny-cua vault init` to store logins and TOTP seeds"));
  return results;
}

export function checkAgent(config: Config, resolve: (name: string) => { command: string; args: string[]; model?: string }): CheckResult[] {
  const name = config.defaultAgent;
  const agent = resolve(name);
  const hasCmd = agent.command === "npx" || spawnSync("which", [agent.command], { encoding: "utf8" }).status === 0;
  if (!hasCmd) return [fail("agent", `ACP agent (${name})`, `"${agent.command}" not found on PATH`, name === "command-code" ? "npm i -g command-code && cmd login" : name === "fx" ? "curl -fsSL https://fx.sh/setup.sh | bash && fx login vercel (it installs to ~/.local/bin, which must be on the service's PATH)" : "Install the agent CLI or change defaultAgent / agents.<name>.command in config.")];
  const results = [ok("agent", `ACP agent (${name})`, `${agent.command} ${agent.args.join(" ")}`.trim()), ok("model", "Model", agent.model ? `${agent.model} (pinned: a task fails rather than run on another model${name === "command-code" && /deepseek-v4\.1-flash/.test(agent.model) ? "; command-code serves its latest DeepSeek V4.1 Flash build, expected to be the 1017 one but not verified" : ""})` : "the agent's own default")];
  const { vision, escalation } = config;
  results.push(
    info("vision", "Vision", vision.enabled && vision.maxCalls > 0 ? `${vision.model ? `${vision.model} in its own session` : `the agent's own model (${agent.model ?? "its default"})`}, a ${vision.lowPx}px annotated screenshot, at most ${vision.maxCalls} per task, only on rule triggers` : "off"),
    info(
      "escalation",
      "Escalation",
      !escalation.enabled || escalation.maxPerTask === 0
        ? "off"
        : escalation.agent !== name
          ? `off for ${name} (escalation.agent is ${escalation.agent})`
          : `${escalation.model ?? agent.model ?? "the agent's own model"} at ${escalation.effort} effort for ${escalation.steps} steps when stuck, at most ${escalation.maxPerTask} times`,
    ),
  );
  return results;
}

/** Minimal JSON-RPC handshake against the agent: initialize, then session/new to prove authentication works. */
export async function probeAgent(spec: { command: string; args: string[]; env?: Record<string, string> }, timeoutMs = 90_000): Promise<CheckResult[]> {
  return new Promise((resolve) => {
    const results: CheckResult[] = [];
    const child = spawn(spec.command, spec.args, { stdio: ["pipe", "pipe", "pipe"], env: spec.env ?? process.env, cwd: process.cwd(), detached: process.platform !== "win32" });
    let buf = "";
    let stage: "init" | "session" | "done" = "init";
    const finish = (extra?: CheckResult) => {
      if (stage === "done") return;
      stage = "done";
      clearTimeout(timer);
      if (extra) results.push(extra);
      try {
        if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      resolve(results);
    };
    const timer = setTimeout(() => finish(fail("agent-probe", "ACP handshake", `no response within ${timeoutMs / 1000}s`, "Run the agent command manually to see what it prints.")), timeoutMs);
    const send = (id: number, method: string, params: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    child.on("error", (e) => finish(fail("agent-probe", "ACP handshake", e.message)));
    child.on("exit", () => finish(fail("agent-probe", "ACP handshake", "agent exited before completing the handshake")));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string; code?: number } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && stage === "init") {
          if (msg.error) return finish(fail("agent-probe", "ACP handshake", `initialize failed: ${msg.error.message}`));
          const info_ = (msg.result?.["agentInfo"] ?? {}) as { name?: string; version?: string };
          const caps = (msg.result?.["agentCapabilities"] ?? {}) as { loadSession?: boolean };
          results.push(ok("agent-probe", "ACP handshake", `${info_.name ?? "agent"} ${info_.version ?? ""} (resume: ${caps.loadSession ? "session/load" : "fresh session only"})`.replace(/\s+/g, " ")));
          stage = "session";
          send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
        } else if (msg.id === 2 && stage === "session") {
          if (msg.error) return finish(fail("agent-auth", "Agent authentication", msg.error.message ?? "session/new failed", "Log in to the agent first (for Command Code: cmd login)."));
          return finish(ok("agent-auth", "Agent authentication", "session created"));
        }
      }
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "penny-cua-doctor", version: VERSION } });
  });
}

export function checkServer(config: Config, paths: Paths): CheckResult[] {
  const results: CheckResult[] = [];
  results.push(info("server", "MCP server", `${config.server.host}:${config.server.port}${config.server.publicUrl ? ` (public: ${config.server.publicUrl})` : ""}`));
  if (config.server.publicUrl && !existsSync(paths.tokensFile)) {
    results.push(fail("tokens", "Tokens", "public URL configured but no tokens exist", "penny-cua token create <client-name>"));
  }
  if (config.server.host !== "127.0.0.1" && config.server.host !== "localhost" && !config.server.publicUrl) {
    results.push(warn("bind", "Network binding", `listening on ${config.server.host}`, "Bind to 127.0.0.1 and expose through a Cloudflare Tunnel (deploy/cloudflared)."));
  }
  if (config.server.publicUrl && config.server.trustProxy === false) {
    results.push(warn("proxy", "Client addresses", "server.trustProxy is false, so every client behind the tunnel shares one address for rate limiting and lockout", "Remove server.trustProxy (the default \"auto\" trusts a local tunnel), or set it to true."));
  }
  const cf = spawnSync("which", ["cloudflared"], { encoding: "utf8" }).status === 0;
  results.push(cf ? ok("cloudflared", "cloudflared", "installed") : info("cloudflared", "cloudflared", "not installed (only needed for public exposure)"));
  return results;
}

function checkIntegrations(config: Config): CheckResult[] {
  const results: CheckResult[] = [];
  const n = config.notifiers;
  results.push(info("notifiers", "Notifiers", [n.telegram && "telegram", n.discord && "discord"].filter(Boolean).join(", ") || "none (questions go to the calling agent only)"));
  results.push(info("captcha", "Captcha solvers", config.captcha.providers.map((p) => p.kind).join(", ") || "none (built-in attempt, then human)"));
  results.push(info("email", "Email codes", [config.email.imap && "imap", config.email.gmail && "gmail"].filter(Boolean).join(", ") || "not configured"));
  return results;
}

export async function checkService(read?: () => Promise<ServiceStatus>): Promise<CheckResult[]> {
  if (!read) return [info("service", "Background service", "not supported here; run penny-cua serve under your own process manager")];
  let s: ServiceStatus;
  try {
    s = await read();
  } catch (err) {
    return [info("service", "Background service", err instanceof Error ? err.message : String(err))];
  }
  if (!s.supported) return [info("service", "Background service", s.detail)];
  if (!s.installed) return [info("service", "Background service", "not installed. `penny-cua service install` keeps penny-cua running in the background and at boot")];
  if (!s.running) return [fail("service", "Background service", s.detail, "penny-cua service logs   (then: penny-cua service restart)")];
  if (s.httpError) return [fail("service", "Background service", s.detail, "Free the port or set server.port in the config (penny-cua setup picks a free one), then penny-cua service restart. penny-cua run still works meanwhile.")];
  const results = [(s.healthy ? ok : warn)("service", "Background service", `${s.detail}${s.pid ? `, pid ${s.pid}` : ""}`, s.healthy ? undefined : "penny-cua service logs")];
  if (s.linger === false) results.push(warn("linger", "Start at boot", "the service stops at logout and does not start at boot", "sudo loginctl enable-linger $USER"));
  return results;
}

/** Whether the MCP/HTTP port can be used: held by our own daemon, free, or taken by something else (named when it can be found). */
export async function checkPort(
  config: Config,
  paths: Paths,
  deps: { available?: (port: number) => Promise<PortCheck>; holder?: typeof portHolder } = {},
): Promise<CheckResult[]> {
  const { host, port } = config.server;
  const state = readHttpState(paths.runDir);
  if (state?.state === "listening") return [ok("port", "Server port", `${host}:${state.port} (penny-cua, pid ${state.pid})`)];
  if (state?.state === "failed") return [fail("port", "Server port", state.error ?? `the HTTP server did not start on ${host}:${port}`, "penny-cua setup picks a free port, or set server.port in the config")];
  const available = deps.available ?? ((p: number) => probePort(p, host));
  if ((await available(port)).ok) return [ok("port", "Server port", `${host}:${port} is free`)];
  const holder = await (deps.holder ?? portHolder)(port);
  const next = await nextFreePort(port + 1, available).catch(() => undefined);
  return [fail("port", "Server port", `${host}:${port} is already in use${holder ? ` by ${holder}` : ""}`, `Set server.port${next ? ` to ${next}` : ""} in the config (penny-cua setup does it), or stop what holds the port`)];
}

/** A vault the background service cannot open: every task would warn "Vault is locked" and logins would be unavailable. */
export function checkVaultForService(paths: Paths, serviceInstalled: boolean, hostPlatform: NodeJS.Platform = platform()): CheckResult[] {
  if (!serviceInstalled || !existsSync(paths.vaultFile)) return [];
  let protection: string | undefined;
  try {
    protection = (JSON.parse(readFileSync(paths.vaultFile, "utf8")) as { protection?: string }).protection;
  } catch {
    return [];
  }
  if (protection === "keychain" && hostPlatform !== "darwin") return [warn("vault-service", "Vault and service", "the vault key is in the OS keychain, which a background service on Linux usually cannot reach", "penny-cua setup, or: penny-cua vault passwd --method keyfile")];
  if (protection !== "passphrase") return [];
  const envFile = join(paths.home, "service.env");
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const file = env["PENNY_CUA_VAULT_PASSPHRASE_FILE"];
  if (env["PENNY_CUA_VAULT_PASSPHRASE"] || (file && existsSync(file))) return [ok("vault-service", "Vault and service", "the service has the vault passphrase (service.env)")];
  return [fail("vault-service", "Vault and service", "the vault is passphrase-protected and the background service has no passphrase, so it stays locked (tasks warn \"Vault is locked\")", "penny-cua setup offers to store it in service.env (mode 600), or: penny-cua vault passwd --method keyfile, then penny-cua service restart")];
}

/** Link sign-in and the spend limits left. Quiet when payments were never set up. */
export async function checkPayments(config: Config, paths: Paths, link: LinkCli = createLinkCli(config)): Promise<CheckResult[]> {
  const title = "Payments (Stripe Link)";
  if (!existsSync(paths.linkAuthFile)) return [info("payments", title, "not set up: run `penny-cua payments setup` to pay at checkouts with one-time Link cards")];
  const version = await link.version();
  if (version === undefined) return [warn("payments", title, "link-cli is not installed or does not run, so tasks cannot pay", "penny-cua payments setup")];
  let auth;
  try {
    auth = await link.authStatus();
  } catch (err) {
    return [warn("payments", title, `could not check the Link login: ${errorMessage(err)}`, "penny-cua payments setup")];
  }
  if (!auth.authenticated) return [warn("payments", title, "not signed in to Link, so tasks cannot pay", "penny-cua payments setup")];
  const mode = config.payments.test ? "; test mode, nothing is charged" : "";
  try {
    const user = await link.userInfo();
    const limits = describeLimits(user);
    const results = [ok("payments", title, `signed in (link-cli ${version})${limits ? `; ${limits}` : ""}${mode}`)];
    if (user.country && !["US", "CA"].includes(user.country)) results.push(warn("payments-country", title, `Link agent payments work for US and Canadian accounts only; this account is in ${user.country}`));
    return results;
  } catch (err) {
    return [warn("payments", title, `signed in, but the spend limits could not be read: ${errorMessage(err)}${mode}`)];
  }
}

export function checkUpdates(config: Config, paths: Paths, pnpmFound: () => boolean = () => spawnSync("pnpm", ["--version"], { encoding: "utf8" }).status === 0): CheckResult[] {
  const install = detectInstall();
  if (install.kind === "unknown") return [info("updates", "Updates", `penny-cua ${install.version} cannot update itself (not a git checkout or a global npm install)`)];
  const state = readUpdateState(paths.home);
  const mode = !config.autoUpdate ? "automatic updates off" : config.update.pin ? `pinned to ${config.update.pin}` : `automatic updates, ${config.update.channel} channel`;
  const results = [info("updates", "Updates", `${install.version} (${install.kind} install, ${mode})${state.lastCheck ? `; last check: ${state.lastCheck.message}` : ""}`)];
  if (install.kind === "git" && !pnpmFound()) results.push(warn("update-pnpm", "Updates", "this is a from-source install and pnpm was not found, which source updates need", "Install pnpm (https://pnpm.io/installation) or run corepack enable if Corepack is installed."));
  if (state.pending) results.push(warn("update-pending", "Update", `${state.pending.record.to} was installed and has not yet run for a minute without failing (start ${state.pending.attempts})`, "penny-cua update --rollback if it keeps failing"));
  return results;
}

export async function runDoctor(ctx: DoctorContext, resolveAgent: (name: string) => { command: string; args: string[]; model?: string; env?: Record<string, string> }): Promise<CheckResult[]> {
  let status: Promise<ServiceStatus> | undefined;
  const read = ctx.serviceStatus ? async () => (status ??= ctx.serviceStatus!()) : undefined;
  const installed = (await read?.().then((s) => s.installed, () => false)) ?? false;
  const results = [
    ...checkRuntime(),
    ...checkState(ctx.paths, ctx.configFile, ctx.configIssues),
    ...checkBrowser(ctx.config),
    ...(await checkDisplay(ctx.config)),
    ...checkDesktop(ctx.config),
    ...checkAgent(ctx.config, resolveAgent),
    ...checkServer(ctx.config, ctx.paths),
    ...(await checkPort(ctx.config, ctx.paths)),
    ...checkIntegrations(ctx.config),
    ...(await checkService(read)),
    ...checkVaultForService(ctx.paths, installed),
    ...(await checkPayments(ctx.config, ctx.paths, ctx.link)),
    ...checkUpdates(ctx.config, ctx.paths),
  ];
  if (ctx.probeAgent) results.push(...(await probeAgent(resolveAgent(ctx.config.defaultAgent))));
  return results;
}

const ICON: Record<CheckStatus, string> = { pass: "✔", warn: "!", fail: "✘", info: "·" };

export function formatDoctor(results: CheckResult[]): string {
  const lines = results.map((r) => `${ICON[r.status]} ${r.title}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`);
  const fails = results.filter((r) => r.status === "fail").length;
  const warns = results.filter((r) => r.status === "warn").length;
  lines.push("", fails ? `${fails} problem(s) must be fixed before penny-cua can run tasks.` : warns ? `Ready, with ${warns} warning(s).` : "All checks passed.");
  return lines.join("\n");
}
