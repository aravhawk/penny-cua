import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import type { Engine } from "../types.js";
import { errorMessage } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import { confirmBoot, createInstaller, guardBoot, runUpdate } from "./updater.js";

const FIRST_CHECK_MS = 2 * 60_000;
const HEALTHY_AFTER_MS = 60_000;
/** Exit status that asks the service manager to start the daemon again (systemd on-failure, launchd KeepAlive). */
export const RESTART_EXIT_CODE = 75;

export interface UpdateLoopOptions {
  config: Config;
  paths: Paths;
  engine: Engine;
  logger: Logger;
  /** Called after an update was installed; the daemon should stop and exit with {@link RESTART_EXIT_CODE}. */
  onUpdated(version: string): void;
}

export async function engineIsIdle(engine: Engine): Promise<boolean> {
  return (await engine.listTasks({ status: ["running", "waiting_input", "queued"], limit: 1 })).length === 0;
}

/** Roll back a new version that cannot start. Returns true when the daemon must exit so the service restarts the old one. */
export async function recoverFromBadUpdate(config: Config, paths: Paths, logger: Logger): Promise<boolean> {
  try {
    const restored = await guardBoot(createInstaller(config, paths), paths);
    if (restored) logger.warn("the updated version failed to start repeatedly; the previous version was restored");
    return restored;
  } catch (err) {
    logger.error("could not roll back the failed update", { error: errorMessage(err) });
    return false;
  }
}

/** Confirm a fresh update once it has stayed up, then check for newer releases on a timer. Returns a stop function. */
export function startUpdateLoop(opts: UpdateLoopOptions): () => void {
  const { config, paths, engine, logger } = opts;
  const timers: NodeJS.Timeout[] = [];
  const confirm = setTimeout(() => confirmBoot(paths), HEALTHY_AFTER_MS);
  confirm.unref();
  timers.push(confirm);
  if (!config.autoUpdate) return () => timers.forEach(clearTimeout);

  const installer = createInstaller(config, paths);
  const check = async (): Promise<void> => {
    try {
      const outcome = await runUpdate(installer, paths, { idle: () => engineIsIdle(engine) });
      if (outcome.status === "updated") {
        logger.info(outcome.message);
        opts.onUpdated(outcome.to);
      } else if (outcome.status === "failed" || outcome.status === "rolled_back") logger.warn(outcome.message);
      else logger.debug(outcome.message);
    } catch (err) {
      logger.warn("update check failed", { error: errorMessage(err) });
    }
  };
  const first = setTimeout(() => void check(), FIRST_CHECK_MS);
  const repeat = setInterval(() => void check(), config.update.intervalHours * 3_600_000);
  timers.push(first, repeat);
  for (const timer of timers) timer.unref();
  return () => timers.forEach((t) => clearTimeout(t));
}
