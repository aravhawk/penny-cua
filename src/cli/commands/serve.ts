import { InvalidArgumentError, type Command } from "commander";
import { createApp } from "../../app.js";
import { createStdioServer } from "../../server/mcp.js";
import { TokenStore } from "../../server/auth/tokens.js";
import { createLogger } from "../../util/logger.js";
import { RESTART_EXIT_CODE, recoverFromBadUpdate, startUpdateLoop } from "../../update/auto.js";
import { serveHttp } from "./serve-http.js";
import { loadServiceEnv } from "../../service/manager.js";
import type { LoadedConfig } from "../../config/load.js";
import type { ConfigInput } from "../../config/schema.js";

interface ServeOptions {
  stdio?: boolean;
  headless?: boolean;
  headed?: boolean;
  host?: string;
  port?: number;
}

export function register(program: Command, load: (overrides?: ConfigInput) => LoadedConfig): void {
  program
    .command("serve")
    .description("Start the daemon: MCP server (Streamable HTTP by default, or stdio), task engine, schedules, notifiers")
    .option("--stdio", "serve MCP over stdin/stdout instead of HTTP (for clients that launch penny-cua themselves)")
    .option("--headless", "always run Chromium without a window")
    .option("--headed", "open a window when a desktop session exists (falls back to headless)")
    .option("--host <host>", "bind address (default 127.0.0.1)")
    .option("--port <n>", "port (default 8787)", (v) => {
      const port = Number(v);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InvalidArgumentError("must be a port number from 1 to 65535");
      return port;
    })
    .action(async (o: ServeOptions) => {
      const overrides: ConfigInput = {};
      if (o.headless) overrides.browser = { headless: true };
      else if (o.headed) overrides.browser = { headless: false };
      if (o.host || o.port) overrides.server = { host: o.host, port: o.port };
      const { config, paths, file } = load(overrides);
      const serviceEnv = loadServiceEnv(paths.home);
      if (!o.stdio && (await recoverFromBadUpdate(config, paths, createLogger({ level: config.logLevel })))) {
        process.exitCode = RESTART_EXIT_CODE;
        return;
      }
      const app = await createApp({ config, paths });
      if (serviceEnv.loaded.length > 0) app.logger.info("read service.env", { variables: serviceEnv.loaded });
      if (serviceEnv.warning) app.logger.warn(serviceEnv.warning);
      app.startScheduler();

      if (o.stdio) {
        const stdio = await createStdioServer({ engine: app.engine, vault: app.vault, logger: app.logger });
        const stop = async () => {
          await stdio.close().catch(() => undefined);
          await app.close();
          process.exit(0);
        };
        process.once("SIGINT", () => void stop());
        process.once("SIGTERM", () => void stop());
        process.stdin.on("close", () => void stop());
        app.logger.info("penny-cua MCP server on stdio", { config: file ?? "defaults" });
        return;
      }

      const tokens = new TokenStore(paths.tokensFile, { defaultTtlDays: config.server.tokenTtlDays });
      let stopDaemon: () => Promise<void> = async () => undefined;
      const stopUpdates = startUpdateLoop({
        config,
        paths,
        engine: app.engine,
        logger: app.logger,
        onUpdated: (version) => {
          if (process.env["PENNY_CUA_SERVICE"] !== "1") return app.logger.info(`updated to ${version}; restart penny-cua to use it`);
          process.exitCode = RESTART_EXIT_CODE;
          void stopDaemon();
        },
      });
      const handle = await serveHttp({ config, paths, engine: app.engine, vault: app.vault, logger: app.logger, tokens }, { onShutdown: async () => { stopUpdates(); await app.close(); } });
      stopDaemon = handle.stop;
      const url = `${handle.server.url}/mcp`;
      process.stderr.write(`penny-cua listening on ${url}\n`);
      if ((await tokens.list()).length === 0) process.stderr.write("No client tokens yet. Create one with: penny-cua token create <name>\n");
      await handle.stopped;
    });
}
