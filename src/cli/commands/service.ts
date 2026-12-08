import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import type { LoadedConfig } from "../../config/load.js";
import { defaultServiceContext, installService, logsCommand, restartService, serviceStatus, uninstallService, type ServiceContext, type ServiceStatus } from "../../service/manager.js";

/**
 * Variables the unit must carry so the daemon uses the same home and config as this command. The service manager
 * does not inherit the shell's environment, so a home that comes from PENNY_CUA_HOME is pinned too, and paths are
 * made absolute because the service runs in another working directory.
 */
export function serviceEnv(loaded: Pick<LoadedConfig, "paths" | "location">): Record<string, string> {
  const { paths, location } = loaded;
  const env: Record<string, string> = {};
  const home = resolve(paths.home);
  if (home !== join(homedir(), ".penny-cua")) env["PENNY_CUA_HOME"] = home;
  if (location !== paths.config) env["PENNY_CUA_CONFIG"] = resolve(location);
  return env;
}

export function serviceContext(loaded: LoadedConfig): ServiceContext {
  const { config, paths } = loaded;
  return defaultServiceContext({ stateDir: paths.home, server: { host: config.server.host, port: config.server.port }, env: serviceEnv(loaded) });
}

export function describeStatus(s: ServiceStatus): string[] {
  if (!s.installed) return [`Service: ${s.detail}`];
  const lines = [`Service: ${s.detail}${s.pid ? ` (pid ${s.pid})` : ""}`, `  unit: ${s.unitFile}`, `  starts at boot: ${s.enabled ? "yes" : "no"}`];
  if (s.httpError) lines.push(`  ✘ HTTP/MCP server is down: ${s.httpError}`, "  tasks from the CLI (penny-cua run) and schedules still work");
  if (s.linger !== undefined) lines.push(`  keeps running after logout: ${s.linger ? "yes" : "no (sudo loginctl enable-linger $USER)"}`);
  return lines;
}

export function register(program: Command, load: () => LoadedConfig): void {
  const service = program.command("service").description("Run penny-cua in the background: install, start at boot, restart on failure");

  service
    .command("install")
    .description("Install and start the background service (systemd user unit on Linux, launchd agent on macOS)")
    .option("--headed", "let browser tasks use a desktop session when one exists (default: always headless)")
    .action(async (o: { headed?: boolean }) => {
      const result = await installService(serviceContext(load()), { headed: o.headed });
      console.log(`penny-cua service ${result.running ? "installed and running" : "installed"} (${result.unitFile})`);
      for (const note of result.notes) console.log(`  ${note}`);
      if (!result.running) console.log("  It is not running yet. Check: penny-cua service status");
      if (result.httpError) console.log(`  ✘ Its HTTP server did not start: ${result.httpError}`);
      console.log("  Logs: penny-cua service logs -f");
    });

  service
    .command("uninstall")
    .description("Stop the service and remove its unit")
    .action(async () => {
      const { removed } = await uninstallService(serviceContext(load()));
      console.log(removed ? "penny-cua service removed." : "penny-cua service was not installed.");
    });

  service
    .command("status")
    .description("Show whether the service is running and healthy")
    .option("--json", "machine-readable output")
    .action(async (o: { json?: boolean }) => {
      const status = await serviceStatus(serviceContext(load()));
      console.log(o.json ? JSON.stringify(status, null, 2) : describeStatus(status).join("\n"));
      if (status.installed && (!status.running || status.httpError)) process.exitCode = 3;
    });

  service
    .command("restart")
    .description("Restart the service (running tasks resume afterwards)")
    .action(async () => {
      await restartService(serviceContext(load()));
      console.log("penny-cua service restarted.");
    });

  service
    .command("logs")
    .description("Print the service log")
    .option("-f, --follow", "keep printing new lines")
    .option("-n, --lines <n>", "how many lines to show", (v) => Number(v), 100)
    .action(async (o: { follow?: boolean; lines: number }) => {
      const cmd = logsCommand(serviceContext(load()), o);
      const child = spawn(cmd.command, cmd.args, { stdio: "inherit" });
      await new Promise<void>((resolve) => child.on("close", () => resolve()));
    });
}
