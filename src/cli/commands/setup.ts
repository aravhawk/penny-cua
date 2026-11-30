import { spawnSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { ensureDirs, formatIssue, loadConfigLenient, saveConfigValue, type ConfigIssue, type LoadedConfig } from "../../config/load.js";
import { normalizeUrl } from "../../config/url.js";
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
  text(question: string, fallback: string): Promise<string>;
}

/** Everything the wizard touches, so it can be run against fakes. */
export interface SetupSteps {
  say(text: string): void;
  prompt: Prompter;
  /** Keys of the existing config file that are invalid (ignored until fixed). */
  configIssues: ConfigIssue[];
  /** Save one config key, or remove it when text is undefined; returns the problems when the value is not acceptable, in which case nothing is written. */
  setConfigValue(path: string[], text: string | undefined): ConfigIssue[];
  /** Move an unreadable config file aside (kept as a .bak copy). */
  discardConfig(): void;
  /** The public URL already configured, shown as the default when asking. */
  publicUrl: string | undefined;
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
}

export interface SetupResult {
  agent?: string;
  vault: "kept" | "created" | "skipped" | "failed";
  service: "installed" | "skipped" | "unsupported" | "failed";
  token: boolean;
  /** Stopped before finishing, with what to do. */
  blocked?: string;
}

const MAX_TRIES = 3;

const show = (r: CheckResult): string => `  ✘ ${r.title}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`;

/** Walk through the invalid keys of an existing config: ask for a corrected value (re-asking when it is still wrong), or offer to remove the key. Returns a reason to stop when the file cannot be used at all. */
async function repairConfig(steps: SetupSteps): Promise<string | undefined> {
  const { say, prompt } = steps;
  say("Config: these settings in your config file are invalid and are ignored (the defaults apply) until fixed");
  for (const issue of steps.configIssues) {
    say(`  ✘ ${formatIssue(issue)}`);
    if (issue.path.length === 0) {
      if (!(await prompt.confirm("Move the unreadable file aside (a .bak copy is kept) and start from the defaults?", false))) return "Fix the config file, or let setup move it aside, then run penny-cua setup again.";
      steps.discardConfig();
      say("  ✔ Moved aside");
      continue;
    }
    const key = issue.path.join(".");
    let fixed = false;
    for (let attempt = 0; attempt < MAX_TRIES && !fixed; attempt++) {
      const answer = (await prompt.text(`New value for ${key} (Enter to skip)`, "")).trim();
      if (!answer) break;
      const problems = steps.setConfigValue(issue.path, answer);
      fixed = problems.length === 0;
      say(fixed ? `  ✔ ${key} saved` : problems.map((p) => `  ✘ ${formatIssue(p)}`).join("\n"));
    }
    if (fixed) continue;
    if (await prompt.confirm(`Remove ${key} from the config so the default is used?`, false)) {
      steps.setConfigValue(issue.path, undefined);
      say(`  ✔ ${key} removed`);
    } else say(`  Left as it is; ${key} stays ignored until you fix it.`);
  }
  return undefined;
}

/** First-run wizard: environment, agent and login, vault, background service, optional client token. Safe to run again. */
export async function runSetup(steps: SetupSteps): Promise<SetupResult> {
  const { say, prompt } = steps;
  const result: SetupResult = { vault: "skipped", service: "skipped", token: false };

  if (steps.configIssues.length > 0) {
    const blocked = await repairConfig(steps);
    if (blocked) return { ...result, blocked };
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
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const answer = (await prompt.text("Public address other machines use to reach this server (a host like penny.example.com or a full URL; Enter to keep local-only)", steps.publicUrl ?? "")).trim();
      if (!answer || answer === steps.publicUrl) break;
      const normalized = normalizeUrl(answer);
      if (!normalized) {
        say(`  ✘ "${answer}" is not a web address; try something like https://penny.example.com`);
        continue;
      }
      const problems = steps.setConfigValue(["server", "publicUrl"], normalized);
      if (problems.length === 0) {
        say(`  ✔ Public address: ${normalized}`);
        break;
      }
      say(problems.map((p) => `  ✘ ${formatIssue(p)}`).join("\n"));
    }
    for (let attempt = 0; attempt < MAX_TRIES && !result.token; attempt++) {
      const name = (await prompt.text("Name for this client (1-80 characters)", "my-agent")).trim();
      if (name.length < 1 || name.length > 80) {
        say("  ✘ A client name needs 1 to 80 characters.");
        continue;
      }
      try {
        const { token, url } = await steps.createToken(name);
        result.token = true;
        say(`  ✔ Token for ${name} (shown once): ${token}\n    MCP endpoint: ${url}/mcp\n    Remote access through a Cloudflare Tunnel: docs/DEPLOYMENT.md`);
      } catch (err) {
        say(`  ✘ ${errorMessage(err)}`);
        break;
      }
    }
    if (!result.token) say("  No token created. penny-cua token create <name> makes one later.");
  } else say("  Skipped. penny-cua token create <name> makes one later.");

  say(`\nDone. Try: penny-cua run "Open news.ycombinator.com and return the top 3 titles as JSON"`);
  return result;
}

function readlinePrompter(): Prompter & { close(): void } {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return {
    async confirm(question, fallback) {
      const answer = (await rl.question(`${question} [${fallback ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
      return answer === "" ? fallback : answer.startsWith("y");
    },
    async choose(question, options, fallback) {
      for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
        const answer = (await rl.question(`${question} (${options.join(", ")}) [${fallback}] `)).trim();
        if (answer === "") return fallback;
        if (options.includes(answer)) return answer;
        console.error(`  "${answer}" is not one of: ${options.join(", ")}`);
      }
      return fallback;
    },
    async text(question, fallback) {
      return (await rl.question(fallback ? `${question} [${fallback}] ` : `${question}: `)).trim() || fallback;
    },
    close: () => rl.close(),
  };
}

const acceptDefaults: Prompter = {
  confirm: async (_question, fallback) => fallback,
  choose: async (_question, _options, fallback) => fallback,
  text: async (_question, fallback) => fallback,
};

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("setup")
    .description("First-run wizard: check the machine, pick and log in the agent, create the vault, install the background service")
    .option("-y, --yes", "accept every default without asking")
    .option("-a, --agent <name>", "agent to set up (default: the configured one)")
    .action(async (o: { yes?: boolean; agent?: string }) => {
      const loaded = load();
      const { config, paths } = loaded;
      const configFile = program.opts<{ config?: string }>().config ?? process.env["PENNY_CUA_CONFIG"] ?? paths.config;
      if (!o.yes && !process.stdin.isTTY) {
        console.error("penny-cua: setup asks questions and needs a terminal. Use --yes to accept the defaults.");
        process.exitCode = 2;
        return;
      }
      ensureDirs(paths);
      const interactive = !o.yes;
      const prompter = interactive ? readlinePrompter() : undefined;
      const context = () => serviceContext(loaded);
      try {
        const result = await runSetup({
          say: (text) => console.log(text),
          prompt: prompter ?? acceptDefaults,
          problems: () => [...checkRuntime(), ...checkBrowser(config)],
          agentProblems: (name) => checkAgent({ ...config, defaultAgent: name }, (n) => resolveAgentConfig(config, n)),
          probe: (name) => {
            const agent = resolveAgentConfig(config, name);
            return probeAgent({ command: agent.command, args: agent.args, env: buildAgentEnv(agent.env) });
          },
          configIssues: loaded.issues ?? [],
          setConfigValue: (path, text) => {
            if (text === undefined) return saveConfigValue(configFile, path, undefined);
            const asText = saveConfigValue(configFile, path, text);
            if (asText.length === 0) return [];
            const asJson = (() => {
              try {
                return JSON.parse(text) as unknown;
              } catch {
                return text;
              }
            })();
            return asJson === text || saveConfigValue(configFile, path, asJson).length > 0 ? asText : [];
          },
          discardConfig: () => {
            if (existsSync(configFile)) renameSync(configFile, `${configFile}.bak`);
          },
          publicUrl: config.server.publicUrl,
          savedAgent: () => o.agent,
          saveAgent: (agent) => void saveConfigValue(configFile, ["defaultAgent"], agent),
          vault: async () => {
            const info = await openVaultForCli({ paths }).info();
            return { initialized: info.initialized, ...(info.protection ? { protection: info.protection } : {}) };
          },
          createVault: async () => {
            const self = selfCommand(["vault", "init"]);
            return spawnSync(self.command, self.args, { stdio: "inherit" }).status === 0;
          },
          serviceSupported: process.platform === "linux" || process.platform === "darwin",
          installService: () => installService(context()),
          createToken: async (name) => {
            const { token } = await new TokenStore(paths.tokensFile, { defaultTtlDays: config.server.tokenTtlDays }).create({ name, scopes: parseScopes("tasks") });
            return { token, url: serverBaseUrl(loadConfigLenient({ file: configFile, home: paths.home }).config) };
          },
          agentNames: Object.keys(AGENT_PRESETS),
          defaultAgent: config.defaultAgent,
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
