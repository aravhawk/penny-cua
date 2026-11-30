import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { checkConfigValue, ensureDirs, problemLabel, readRawConfig, setConfigAside, storeConfigValue, writeConfigFile, type ConfigProblem, type LoadedConfig } from "../../config/load.js";
import { checkAgent, checkBrowser, checkRuntime, probeAgent, type CheckResult } from "../../doctor/checks.js";
import { AGENT_PRESETS, resolveAgentConfig } from "../../engine/acp/presets.js";
import { buildAgentEnv } from "../../engine/acp/env.js";
import { installService, type InstallResult } from "../../service/manager.js";
import { TokenStore, parseScopes } from "../../server/auth/tokens.js";
import { errorMessage } from "../../util/errors.js";
import { selfCommand } from "../../util/self.js";
import { openVaultForCli } from "../../vault/index.js";
import { serverBaseUrl } from "./token.js";
import { serviceContext } from "./service.js";

export interface Prompter {
  confirm(question: string, fallback: boolean): Promise<boolean>;
  choose(question: string, options: string[], fallback: string): Promise<string>;
  /** validate returns a reason when the answer is not acceptable; the question is asked again. */
  text(question: string, fallback: string, validate?: (answer: string) => string | undefined): Promise<string>;
  /** False when the answers are defaults rather than a person's. */
  interactive?: boolean;
}

/** Everything the wizard touches, so it can be run against fakes. */
export interface SetupSteps {
  say(text: string): void;
  prompt: Prompter;
  problems(): CheckResult[];
  agentProblems(agent: string): CheckResult[];
  probe(agent: string): Promise<CheckResult[]>;
  savedAgent(): string | undefined;
  saveAgent(agent: string): void;
  vault(): Promise<{ initialized: boolean; protection?: string }>;
  createVault(): Promise<boolean>;
  serviceSupported: boolean;
  installService(): Promise<InstallResult>;
  createToken(name: string): Promise<{ token: string; url: string }>;
  agentNames: string[];
  defaultAgent: string;
  configFile: string;
  configProblems(): ConfigProblem[];
  /** Validates the answer for one key and stores it; nothing is written when it is not acceptable. */
  setConfig(path: string[], answer: string): { ok: true } | { ok: false; message: string };
  removeConfig(path: string[]): void;
  setAsideConfig(): string;
}

export interface SetupResult {
  agent?: string;
  vault: "kept" | "created" | "skipped" | "failed";
  service: "installed" | "skipped" | "unsupported" | "failed";
  token: boolean;
  /** Stopped before finishing, with what to do. */
  blocked?: string;
}

const show = (r: CheckResult): string => `  ✘ ${r.title}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`;

/** First-run wizard: environment, agent and login, vault, background service, optional client token. Safe to run again. */
export async function runSetup(steps: SetupSteps): Promise<SetupResult> {
  const { say, prompt } = steps;
  const result: SetupResult = { vault: "skipped", service: "skipped", token: false };

  for (let round = 0; steps.configProblems().length > 0; round += 1) {
    const problem = steps.configProblems()[0]!;
    const label = problemLabel(problem);
    if (round === 0) say("Configuration");
    say(`  ✘ ${label}: ${problem.message}`);
    if (round >= 50) return { ...result, blocked: `Fix ${label} in ${steps.configFile} by hand, then run penny-cua setup again.` };
    if (prompt.interactive === false) return { ...result, blocked: `Fix ${label} in ${steps.configFile}, or run penny-cua setup in a terminal to be asked.` };
    if (problem.source === "env") return { ...result, blocked: `${label} comes from the environment: correct or unset it, then run penny-cua setup again.` };

    if (label === "(file)" || label === "(root)") {
      if (!(await prompt.confirm(`Move ${steps.configFile} aside (kept as .bak) and start from the defaults?`, false))) {
        return { ...result, blocked: `Repair ${steps.configFile} by hand, then run penny-cua setup again.` };
      }
      say(`  moved to ${steps.setAsideConfig()}`);
      continue;
    }
    for (;;) {
      const answer = await prompt.text(`New value for ${label} (blank removes it, so the default applies)`, "");
      if (!answer) {
        steps.removeConfig(problem.path);
        break;
      }
      const stored = steps.setConfig(problem.path, answer);
      if (stored.ok) break;
      say(`  ✘ ${stored.message}`);
    }
    say(`  ✔ ${label} updated`);
  }

  say("1/5 Environment");
  const problems = steps.problems().filter((r) => r.status === "fail");
  if (problems.length > 0) {
    say(problems.map(show).join("\n"));
    return { ...result, blocked: "Fix the problems above, then run penny-cua setup again." };
  }
  say("  ✔ Node, agent-browser and Chromium are ready");

  say("2/5 Agent");
  const agent = await prompt.choose("Which ACP agent should do the work?", steps.agentNames, steps.savedAgent() ?? steps.defaultAgent);
  result.agent = agent;
  const missing = steps.agentProblems(agent).filter((r) => r.status === "fail");
  if (missing.length > 0) {
    say(missing.map(show).join("\n"));
    return { ...result, blocked: `Install ${agent}, then run penny-cua setup again.` };
  }
  const probed = await steps.probe(agent);
  const failed = probed.find((r) => r.status === "fail");
  if (failed) {
    say(show(failed));
    return { ...result, blocked: failed.fix ?? `Log in to ${agent}, then run penny-cua setup again.` };
  }
  steps.saveAgent(agent);
  say(`  ✔ ${agent} starts and is logged in`);

  say("3/5 Vault");
  const vault = await steps.vault();
  if (vault.initialized) {
    result.vault = "kept";
    say(`  ✔ A vault already exists (protection: ${vault.protection ?? "unknown"})`);
  } else if (await prompt.confirm("Create an encrypted vault for logins, 2FA seeds and cards?", true)) {
    result.vault = (await steps.createVault()) ? "created" : "failed";
    say(result.vault === "created" ? "  ✔ Vault created" : "  ✘ Vault creation failed; run penny-cua vault init later");
  } else say("  Skipped. Run penny-cua vault init when you want one.");

  say("4/5 Background service");
  if (!steps.serviceSupported) {
    result.service = "unsupported";
    say("  Not supported on this system; run penny-cua serve under your own process manager.");
  } else if (await prompt.confirm("Install the service so penny-cua runs headless in the background and starts at boot?", true)) {
    try {
      const installed = await steps.installService();
      result.service = "installed";
      say(`  ✔ Service ${installed.running ? "running" : "installed"} (${installed.unitFile})`);
      for (const note of installed.notes) say(`    ${note}`);
      if (vault.initialized && vault.protection && vault.protection !== "keyfile") {
        say("    The service cannot prompt for a vault passphrase. For a passphrase vault put PENNY_CUA_VAULT_PASSPHRASE in ~/.penny-cua/service.env (mode 600); if the OS keychain is not reachable from a background service, run penny-cua vault passwd --method keyfile.");
      }
    } catch (err) {
      result.service = "failed";
      say(`  ✘ ${errorMessage(err)}`);
    }
  } else say("  Skipped. Run penny-cua service install any time.");

  say("5/5 Other agents");
  if (await prompt.confirm("Create a token so another agent (Claude Code, Cursor, ...) can hand tasks to penny-cua?", false)) {
    const name = await prompt.text("Name for this client", "my-agent", (answer) => (answer.length >= 1 && answer.length <= 80 ? undefined : "use 1-80 characters"));
    const { token, url } = await steps.createToken(name);
    result.token = true;
    say(`  ✔ Token for ${name} (shown once): ${token}\n    MCP endpoint: ${url}/mcp\n    Remote access through a Cloudflare Tunnel: docs/DEPLOYMENT.md`);
  } else say("  Skipped. penny-cua token create <name> makes one later.");

  say(`\nDone. Try: penny-cua run "Open news.ycombinator.com and return the top 3 titles as JSON"`);
  return result;
}

const MAX_INVALID_ANSWERS = 5;

/** Questions that keep asking until the answer makes sense, instead of guessing what a stray word meant. */
export function createPrompter(ask: (question: string) => Promise<string>, say: (text: string) => void): Prompter {
  const tooMany = (): never => {
    throw new Error("too many unusable answers; run penny-cua setup again");
  };
  return {
    interactive: true,
    async confirm(question, fallback) {
      for (let attempt = 0; attempt < MAX_INVALID_ANSWERS; attempt += 1) {
        const answer = (await ask(`${question} [${fallback ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
        if (answer === "") return fallback;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
        say("  Please answer y or n.");
      }
      return tooMany();
    },
    async choose(question, options, fallback) {
      for (let attempt = 0; attempt < MAX_INVALID_ANSWERS; attempt += 1) {
        const answer = (await ask(`${question} (${options.join(", ")}) [${fallback}] `)).trim();
        if (answer === "") return fallback;
        const named = options.find((option) => option.toLowerCase() === answer.toLowerCase());
        const numbered = /^\d+$/.test(answer) ? options[Number(answer) - 1] : undefined;
        if (named ?? numbered) return (named ?? numbered)!;
        say(`  Choose one of: ${options.join(", ")}`);
      }
      return tooMany();
    },
    async text(question, fallback, validate) {
      for (let attempt = 0; attempt < MAX_INVALID_ANSWERS; attempt += 1) {
        const answer = (await ask(`${question} [${fallback}] `)).trim() || fallback;
        const reason = validate?.(answer);
        if (!reason) return answer;
        say(`  ✘ ${reason}`);
      }
      return tooMany();
    },
  };
}

function readlinePrompter(): Prompter & { close(): void } {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return { ...createPrompter((question) => rl.question(question), (text) => console.error(text)), close: () => rl.close() };
}

const acceptDefaults: Prompter = {
  interactive: false,
  confirm: async (_question, fallback) => fallback,
  choose: async (_question, _options, fallback) => fallback,
  text: async (_question, fallback) => fallback,
};

/** What setup needs to repair a broken configuration: the problems found at startup, and a way to read it again. */
export interface ConfigRepair {
  problems: ConfigProblem[];
  reload(): { loaded: LoadedConfig; problems: ConfigProblem[] };
}

export function register(program: Command, load: () => LoadedConfig, repair: ConfigRepair = { problems: [], reload: () => ({ loaded: load(), problems: [] }) }): void {
  program
    .command("setup")
    .description("First-run wizard: check the machine, pick and log in the agent, create the vault, install the background service")
    .option("-y, --yes", "accept every default without asking")
    .option("-a, --agent <name>", "agent to set up (default: the configured one)")
    .action(async (o: { yes?: boolean; agent?: string }) => {
      let current = { loaded: load(), problems: repair.problems };
      const refresh = (): void => {
        current = repair.reload();
      };
      const known = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(current.loaded.config.agents)])];
      if (o.agent && !known.includes(o.agent)) {
        console.error(`penny-cua: unknown agent "${o.agent}". Choose one of: ${known.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      if (!o.yes && !process.stdin.isTTY) {
        console.error("penny-cua: setup asks questions and needs a terminal. Use --yes to accept the defaults.");
        process.exitCode = 2;
        return;
      }
      ensureDirs(current.loaded.paths);
      const interactive = !o.yes;
      const prompter = interactive ? readlinePrompter() : undefined;
      const configFile = (): string => current.loaded.file ?? current.loaded.paths.config;
      const context = () => serviceContext(current.loaded);
      try {
        const result = await runSetup({
          say: (text) => console.log(text),
          prompt: prompter ?? acceptDefaults,
          configFile: configFile(),
          configProblems: () => current.problems,
          setConfig: (path, answer) => {
            const checked = checkConfigValue(configFile(), path, answer);
            if (!checked.ok) return checked;
            storeConfigValue(configFile(), path, checked.value);
            refresh();
            return { ok: true };
          },
          removeConfig: (path) => {
            storeConfigValue(configFile(), path, undefined);
            refresh();
          },
          setAsideConfig: () => {
            const aside = setConfigAside(configFile());
            refresh();
            return aside;
          },
          problems: () => [...checkRuntime(), ...checkBrowser(current.loaded.config)],
          agentProblems: (name) => checkAgent({ ...current.loaded.config, defaultAgent: name }, (n) => resolveAgentConfig(current.loaded.config, n)),
          probe: (name) => {
            const agent = resolveAgentConfig(current.loaded.config, name);
            return probeAgent({ command: agent.command, args: agent.args, env: buildAgentEnv(agent.env) });
          },
          savedAgent: () => o.agent ?? (readRawConfig(current.loaded.paths.config)["defaultAgent"] as string | undefined),
          saveAgent: (agent) => writeConfigFile(current.loaded.paths.config, { ...readRawConfig(current.loaded.paths.config), defaultAgent: agent }),
          vault: async () => {
            const info = await openVaultForCli({ paths: current.loaded.paths }).info();
            return { initialized: info.initialized, ...(info.protection ? { protection: info.protection } : {}) };
          },
          createVault: async () => {
            const self = selfCommand(["vault", "init"]);
            return spawnSync(self.command, self.args, { stdio: "inherit" }).status === 0;
          },
          serviceSupported: process.platform === "linux" || process.platform === "darwin",
          installService: () => installService(context()),
          createToken: async (name) => {
            const { config, paths } = current.loaded;
            const { token } = await new TokenStore(paths.tokensFile, { defaultTtlDays: config.server.tokenTtlDays }).create({ name, scopes: parseScopes("tasks") });
            return { token, url: serverBaseUrl(config) };
          },
          agentNames: known,
          defaultAgent: current.loaded.config.defaultAgent,
        });
        if (result.blocked) {
          console.log(`\nStopped: ${result.blocked}`);
          process.exitCode = 1;
        }
      } finally {
        prompter?.close();
      }
    });
}
