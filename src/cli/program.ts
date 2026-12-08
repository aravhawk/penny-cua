import { Command, InvalidArgumentError } from "commander";
import { loadConfig, loadConfigLenient, type LoadedConfig } from "../config/load.js";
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
import { register as registerPayments } from "./commands/payments.js";
import { VERSION } from "../version.js";

/** Reject `--home ""` / `--config ""`, which would otherwise be ignored silently and fall back to the defaults. */
function nonEmptyPath(value: string): string {
  if (!value.trim()) throw new InvalidArgumentError("must not be empty");
  return value;
}

/** The penny-cua command tree. main.ts parses argv with it; tests walk it to check documented commands and flags. */
export function createProgram(): Command {
  const program = new Command("penny-cua")
    .description("Economical computer-use agent: hand browser and desktop tasks to a cheap ACP agent")
    .version(VERSION)
    .option("--home <dir>", "state directory (default ~/.penny-cua, env PENNY_CUA_HOME)", nonEmptyPath)
    .option("--config <file>", "config file (default <home>/config.json, env PENNY_CUA_CONFIG)", nonEmptyPath);

  /** Global --home / --config, read at action time (after commander parsed them). */
  function location(): { home?: string; file?: string; requireFile: true } {
    const { home, config } = program.opts<{ home?: string; config?: string }>();
    return { ...(home ? { home } : {}), ...(config ? { file: config } : {}), requireFile: true };
  }

  /** The configuration is read only by commands that use it, so --help, --version and the internal relays never depend on it. */
  let cached: LoadedConfig | undefined;
  const load = (overrides?: ConfigInput): LoadedConfig => {
    if (overrides) return loadConfig({ ...location(), overrides });
    cached ??= loadConfig(location());
    return cached;
  };
  /** setup, doctor and init are how a broken config gets repaired, so they read it leniently. */
  const loadLenient = (): LoadedConfig => loadConfigLenient(location());

  registerRun(program, load);
  registerServe(program, load);
  registerDoctor(program, loadLenient);
  registerInit(program, loadLenient);
  registerInfo(program, load);
  registerService(program, load);
  registerSetup(program, loadLenient);
  registerUpdate(program, load);
  registerPayments(program, load);
  registerTasksCommand(program, { load });
  const lazy = {
    get config() {
      return load().config;
    },
    get paths() {
      return load().paths;
    },
    getVault: async () => openVaultForCli({ paths: load().paths }),
  };
  registerVault(program, lazy);
  registerToken(program, lazy);
  registerToolsMcpCommand(program);
  registerBrowserMcp(program);

  return program;
}
