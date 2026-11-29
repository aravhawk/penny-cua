#!/usr/bin/env node
import { Command } from "commander";
import { loadConfig, type LoadedConfig } from "../config/load.js";
import { PennyError, errorMessage } from "../util/errors.js";
import { registerTasksCommand, registerToolsMcpCommand } from "../engine/index.js";
import type { ConfigInput } from "../config/schema.js";
import { openVaultForCli } from "../vault/index.js";
import { register as registerVault } from "./commands/vault.js";
import { register as registerToken } from "./commands/token.js";
import { register as registerBrowserMcp } from "./commands/browser-mcp.js";
import { register as registerRun } from "./commands/run.js";
import { register as registerServe } from "./commands/serve.js";
import { register as registerDoctor } from "./commands/doctor.js";
import { register as registerInit } from "./commands/init.js";
import { register as registerInfo } from "./commands/info.js";
import { register as registerService } from "./commands/service.js";
import { register as registerUpdate } from "./commands/update.js";
import { VERSION } from "../version.js";

const program = new Command("penny-cua")
  .description("Economical computer-use agent: hand browser and desktop tasks to a cheap ACP agent")
  .version(VERSION)
  .option("--home <dir>", "state directory (default ~/.penny-cua, env PENNY_CUA_HOME)")
  .option("--config <file>", "config file (default <home>/config.json, env PENNY_CUA_CONFIG)");

function earlyOptions(): { home?: string; config?: string } {
  const probe = new Command().allowUnknownOption().allowExcessArguments().helpOption(false).option("--home <dir>").option("--config <file>");
  probe.parse(process.argv);
  return probe.opts();
}

let cached: LoadedConfig | undefined;
const load = (overrides?: ConfigInput): LoadedConfig => {
  if (overrides) return loadConfig({ ...earlyOptions(), overrides });
  cached ??= loadConfig(earlyOptions());
  return cached;
};

try {
  const { config, paths } = load();
  registerRun(program, load);
  registerServe(program, load);
  registerDoctor(program, load);
  registerInit(program, load);
  registerInfo(program, load);
  registerService(program, load);
  registerUpdate(program, load);
  registerTasksCommand(program, { load });
  registerVault(program, { config, paths, getVault: async () => openVaultForCli({ paths }) });
  registerToken(program, { config, paths });
  registerToolsMcpCommand(program);
  registerBrowserMcp(program);
} catch (err) {
  console.error(`penny-cua: invalid configuration: ${errorMessage(err)}`);
  process.exit(2);
}

try {
  await program.parseAsync(process.argv);
} catch (err) {
  console.error(`penny-cua: ${errorMessage(err)}`);
  if (err instanceof PennyError && err.hint) console.error(`  fix: ${err.hint}`);
  process.exitCode = 1;
}
