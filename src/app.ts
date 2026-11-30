import { existsSync } from "node:fs";
import type { Config } from "./config/schema.js";
import { ensureDirs, resolveSecretRef } from "./config/load.js";
import type { Paths } from "./config/paths.js";
import { createBrowserFactory } from "./browser/env.js";
import { createEngine, createNotifiers, Scheduler, type PennyEngine } from "./engine/index.js";
import { createIdentityTools } from "./identity/tools.js";
import type { Notifier, Redactor, Vault } from "./types.js";
import { createLogger, type Logger } from "./util/logger.js";
import { SecretRedactor } from "./util/redact.js";
import { createVault } from "./vault/index.js";
import { LazyVault } from "./vault/lazy.js";

export interface App {
  config: Config;
  paths: Paths;
  logger: Logger;
  vault: Vault;
  redactor: Redactor;
  engine: PennyEngine;
  notifiers: Notifier[];
  /** Start cron schedules from config (idempotent). */
  startScheduler(): void;
  /** Stop schedules and the engine. Running tasks stay on disk and recover on the next start. */
  close(): Promise<void>;
}

/** Composition root: wires config, vault, redaction, browser, identity tools, notifiers and the engine. */
export async function createApp(opts: { config: Config; paths: Paths; logger?: Logger }): Promise<App> {
  const { config, paths } = opts;
  ensureDirs(paths);
  const redactor = new SecretRedactor();
  const logger = opts.logger ?? createLogger({ level: config.logLevel, redactor });
  const vault = new LazyVault(paths.vaultFile, () => createVault({ file: paths.vaultFile, warn: (m) => logger.warn(m) }));
  const resolveSecret = (ref: Parameters<typeof resolveSecretRef>[0]) => resolveSecretRef(ref, vault);
  const notifiers = createNotifiers(config, { logger, redactor, resolveSecret });

  const engine = createEngine({
    config,
    paths,
    vault,
    redactor,
    logger,
    browserFactory: createBrowserFactory(config, paths),
    identityToolsFactory: (ctx) => createIdentityTools(ctx, undefined, { vault: existsSync(paths.vaultFile), email: Boolean(config.email.imap || config.email.gmail), payments: existsSync(paths.linkAuthFile) }),
    notifiers,
  });
  await engine.start();

  let scheduler: Scheduler | undefined;
  return {
    config,
    paths,
    logger,
    vault,
    redactor,
    engine,
    notifiers,
    startScheduler() {
      if (scheduler || config.schedule.cron.length === 0) return;
      scheduler = new Scheduler({
        entries: config.schedule.cron,
        logger,
        submit: (spec, info) => engine.startTask({ ...spec, metadata: { ...spec.metadata, cron: info.name } }),
      });
      scheduler.start();
    },
    async close() {
      scheduler?.stop();
      await engine.shutdown();
    },
  };
}
