import { existsSync } from "node:fs";
import type { Command } from "commander";
import { ensureDirs, writeConfigFile, type LoadedConfig } from "../../config/load.js";
import type { ConfigInput } from "../../config/schema.js";
import { AGENT_PRESETS } from "../../engine/acp/presets.js";

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("init")
    .description("Create the state directory and a starter config")
    .option("-a, --agent <name>", "default ACP agent", "command-code")
    .option("--headless", "always run Chromium without a window (default: a window only when a desktop session exists)")
    .option("--force", "overwrite an existing config")
    .action((o: { agent: string; headless?: boolean; force?: boolean }) => {
      const { config, paths } = load();
      const known = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])];
      if (!known.includes(o.agent)) {
        console.error(`penny-cua: unknown agent "${o.agent}". Choose one of: ${known.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      ensureDirs(paths);
      if (existsSync(paths.config) && !o.force) {
        console.log(`Config already exists at ${paths.config} (use --force to overwrite).`);
        return;
      }
      const starter: ConfigInput = {
        defaultAgent: o.agent,
        limits: { maxConcurrent: 1, maxSteps: 60, timeoutSec: 900, budgetUsd: 0.25 },
      };
      if (o.headless) starter.browser = { headless: true };
      writeConfigFile(paths.config, starter);
      console.log(`Wrote ${paths.config}\n\nNext steps:\n  1. Log in to your agent (Command Code: cmd login)\n  2. penny-cua doctor --probe\n  3. penny-cua run "open example.com and tell me the heading"\n  4. penny-cua vault init   # to store logins, TOTP seeds and cards\n`);
    });
}
