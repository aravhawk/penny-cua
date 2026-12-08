import type { Command } from "commander";
import type { LoadedConfig } from "../../config/load.js";
import { controlRequest, DaemonNotRunningError } from "../../engine/control.js";
import type { Task } from "../../types.js";
import { createInstaller, detectInstall, rollbackLastUpdate, runUpdate } from "../../update/updater.js";
import { VERSION } from "../../version.js";

const ACTIVE = new Set(["running", "waiting_input", "queued"]);

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("update")
    .description("Update penny-cua to the newest release of its channel (git checkout or global npm install)")
    .option("--check", "only report whether a newer version exists")
    .option("--rollback", "restore the version from before the last update")
    .action(async (o: { check?: boolean; rollback?: boolean }) => {
      const { config, paths } = load();
      const installer = createInstaller(config, paths);
      if (o.rollback) {
        console.log(await rollbackLastUpdate(installer, paths));
        return;
      }
      const install = detectInstall();
      const idle = async (): Promise<boolean> => {
        try {
          // Without a limit the daemon lists only its newest 100 tasks, and an older one may still be queued or waiting.
          return !(await controlRequest<Task[]>(paths.runDir, "GET", "/tasks?limit=1000000")).some((t) => ACTIVE.has(t.status));
        } catch (err) {
          if (err instanceof DaemonNotRunningError) return true;
          throw err;
        }
      };
      const outcome = await runUpdate(installer, paths, { idle, checkOnly: o.check });
      console.log(`penny-cua ${VERSION} (${install.kind} install, ${config.update.pin ? `pinned to ${config.update.pin}` : `${config.update.channel} channel`}): ${outcome.message}`);
      if (outcome.status === "updated") console.log("Restart the background service to use it: penny-cua service restart");
      if (outcome.status === "failed" || outcome.status === "rolled_back") process.exitCode = 1;
    });

  program
    .command("self-test", { hidden: true })
    .description("Internal: prove this build starts and accepts the current configuration")
    .action(() => {
      load();
      console.log(`ok ${VERSION}`);
    });
}
