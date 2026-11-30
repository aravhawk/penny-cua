#!/usr/bin/env node
import { Command } from "commander";
import { loadConfig, loadConfigLenient, type LoadedConfig } from "../config/load.js";
import { ZodError } from "zod";
import { errorMessage, explainError } from "../util/errors.js";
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
import { register as registerSetup } from "./commands/setup.js";
import { register as registerUpdate } from "./commands/update.js";
import { VERSION } from "../version.js";

const program = new Command("penny-cua")
  .description("Economical computer-use agent: hand browser and desktop tasks to a cheap ACP agent")
  .version(VERSION)
  .option("--home <dir>", "state directory (default ~/.penny-cua, env PENNY_CUA_HOME)")
  .option("--config <file>", "config file (default <home>/config.json, env PENNY_CUA_CONFIG)");

function earlyOptions(): { home?: string; file?: string; command?: string } {
  const probe = new Command().allowUnknownOption().allowExcessArguments().helpOption(false).option("--home <dir>").option("--config <file>").argument("[command]");
  probe.parse(process.argv);
  const { home, config } = probe.opts<{ home?: string; config?: string }>();
  const [command] = probe.args;
  return { ...(home ? { home } : {}), ...(config ? { file: config } : {}), ...(command ? { command } : {}) };
}

const { command: requested, ...early } = earlyOptions();
/** setup and doctor are how a broken config gets repaired, so a bad file must not stop them from starting. */
const read = requested === "setup" || requested === "doctor" ? loadConfigLenient : loadConfig;

let cached: LoadedConfig | undefined;
const load = (overrides?: ConfigInput): LoadedConfig => {
  if (overrides) return read({ ...early, overrides });
  cached ??= read(early);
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
  registerSetup(program, load);
  registerUpdate(program, load);
  registerTasksCommand(program, { load });
  registerVault(program, { config, paths, getVault: async () => openVaultForCli({ paths }) });
  registerToken(program, { config, paths });
  registerToolsMcpCommand(program);
  registerBrowserMcp(program);
} catch (err) {
  const issues = err instanceof ZodError ? err.issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n") : `  ${errorMessage(err)}`;
  console.error(`penny-cua: the configuration is invalid:\n${issues}\n  fix: run penny-cua setup to repair it, or edit the file named by --config, PENNY_CUA_CONFIG or ~/.penny-cua/config.json (docs/CONFIGURATION.md)`);
  process.exit(2);
}

try {
  await program.parseAsync(process.argv);
} catch (err) {
  const { message, fix } = explainError(err);
  console.error(`penny-cua: ${message}`);
  if (fix) console.error(`  fix: ${fix}`);
  process.exitCode = 1;
}
