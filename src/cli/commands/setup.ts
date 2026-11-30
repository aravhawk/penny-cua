import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { Command } from "commander";
import { ensureDirs, formatIssue, loadConfigLenient, saveConfigText, saveConfigValue, setConfigAside, type ConfigIssue, type LoadedConfig } from "../../config/load.js";
import { parseWebUrl } from "../../config/url.js";
import { checkAgent, checkBrowser, checkRuntime, probeAgent, type CheckResult } from "../../doctor/checks.js";
import { AGENT_PRESETS, resolveAgentConfig } from "../../engine/acp/presets.js";
import { buildAgentEnv } from "../../engine/acp/env.js";
import { readHttpState } from "../../service/http-state.js";
import { installService, type InstallResult } from "../../service/manager.js";
import { TokenStore, parseScopes } from "../../server/auth/tokens.js";
import { errorMessage } from "../../util/errors.js";
import { isPortFree, nextFreePort, portHolder } from "../../util/port.js";
import { detectKeychain } from "../../vault/keychain.js";
import { selfCommand } from "../../util/self.js";
import { openVaultForCli } from "../../vault/index.js";
import { serverBaseUrl } from "./token.js";
import { serviceContext } from "./service.js";
import { storeVaultPassphrase, vaultToKeyfile } from "./setup-vault.js";

export interface Prompter {
  confirm(question: string, fallback: boolean): Promise<boolean>;
  choose(question: string, options: string[], fallback: string): Promise<string>;
  text(question: string, fallback: string): Promise<string>;
  /** Ask for a secret without echoing it; an empty answer means "not now". */
  secret(question: string): Promise<string>;
}

/** Everything the wizard touches, so it can be run against fakes. */
export interface SetupSteps {
  say(text: string): void;
  prompt: Prompter;
  /** Settings of the existing configuration that are invalid (ignored until fixed). */
  configIssues: ConfigIssue[];
  /** Save one config key from typed text, or remove it when text is undefined; returns the problems when the value is not acceptable, in which case nothing is written. */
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
  /** Where the service reads PENNY_CUA_VAULT_PASSPHRASE and other secrets from. */
  serviceEnvFile: string;
  serviceSupported: boolean;
  /** The configured listen address and port, and the port to suggest: the configured one when it is free, else the next free one. */
  portPlan(): Promise<{ host: string; port: number; suggested: number }>;
  /** Whether a port can be listened on (the daemon's own port counts as free), and who holds it when it cannot. */
  checkPort(port: number): Promise<{ free: boolean; holder?: string }>;
  /** Whether a vault key kept in the OS keychain would be reachable from the background service. */
  keychainReachable: boolean;
  /** Check the passphrase opens the vault, then store it in service.env (mode 600). Returns what went wrong, or undefined. */
  storeVaultPassphrase(passphrase: string): Promise<string | undefined>;
  /** Re-protect the vault with a key file (given the passphrase when it has one). Returns what went wrong, or undefined. */
  vaultToKeyfile(passphrase: string | undefined): Promise<string | undefined>;
  installService(): Promise<InstallResult>;
  createToken(name: string): Promise<{ token: string; url: string }>;
  agentNames: string[];
  defaultAgent: string;
}

export interface SetupResult {
  agent?: string;
  vault: "kept" | "created" | "skipped" | "failed";
  service: "installed" | "skipped" | "unsupported" | "failed";
  /** How the background service opens the vault; "locked" means it cannot. */
  vaultUnlock?: "service.env" | "keyfile" | "keychain" | "locked";
  token: boolean;
  /** Stopped before finishing, with what to do. */
  blocked?: string;
}

const MAX_TRIES = 3;

const show = (r: CheckResult): string => `  ✘ ${r.title}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`;
const showIssues = (issues: ConfigIssue[]): string => issues.map((p) => `  ✘ ${formatIssue(p)}`).join("\n");

/** Walk through the invalid settings: ask for a corrected value (re-asking when it is still wrong), or offer to remove the key. Returns a reason to stop when the file cannot be used at all. */
async function repairConfig(steps: SetupSteps): Promise<string | undefined> {
  const { say, prompt } = steps;
  say("Config: these settings are invalid and are ignored (the defaults apply) until fixed");
  for (const issue of steps.configIssues) {
    say(`  ✘ ${formatIssue(issue)}`);
    if (issue.env) {
      say(`  Fix or unset the environment variable ${issue.env}; setup cannot change it.`);
      continue;
    }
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
      say(fixed ? `  ✔ ${key} saved` : showIssues(problems));
    }
    if (fixed) continue;
    if (await prompt.confirm(`Remove ${key} from the config so the default is used?`, false)) {
      steps.setConfigValue(issue.path, undefined);
      say(`  ✔ ${key} removed`);
    } else say(`  Left as it is; ${key} stays ignored until you fix it.`);
  }
  return undefined;
}

/** Ask which port the HTTP/MCP server uses, suggesting one that is free here. Enter accepts it. Returns the address in use. */
async function askPort(steps: SetupSteps): Promise<string> {
  const { say, prompt } = steps;
  const { host, port, suggested } = await steps.portPlan();
  const where = (n: number): string => `${["0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host}:${n}`;
  if (suggested !== port) {
    const { holder } = await steps.checkPort(port);
    say(`  Port ${port} is already in use${holder ? ` by ${holder}` : ""}; suggesting ${suggested}.`);
  }
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const answer = (await prompt.text("Port for the HTTP/MCP server", String(suggested))).trim();
    const chosen = Number(answer);
    if (!/^\d+$/.test(answer) || chosen < 1 || chosen > 65535) {
      say(`  ✘ "${answer}" is not a port number (1 to 65535).`);
      continue;
    }
    const status = await steps.checkPort(chosen);
    if (!status.free) {
      say(`  ✘ Port ${chosen} is already in use${status.holder ? ` by ${status.holder}` : ""}.`);
      continue;
    }
    if (chosen === port) {
      say(`  ✔ Port ${chosen}`);
      return where(chosen);
    }
    const problems = steps.setConfigValue(["server", "port"], String(chosen));
    if (problems.length > 0) {
      say(showIssues(problems));
      continue;
    }
    say(`  ✔ Port ${chosen}`);
    return where(chosen);
  }
  say(`  Port left at ${port}${(await steps.checkPort(port)).free ? "" : "; it is in use, so the HTTP/MCP server cannot start until it is freed (penny-cua run still works)"}.`);
  return where(port);
}

/** A background service cannot type a passphrase or (usually) reach the OS keychain: make sure it can open the vault, or say plainly that it cannot. */
async function prepareVault(steps: SetupSteps, protection: string | undefined): Promise<NonNullable<SetupResult["vaultUnlock"]>> {
  if (protection === "keyfile" || protection === undefined) return "keyfile";
  if (protection === "keychain" && steps.keychainReachable) return "keychain";
  const { say, prompt } = steps;
  const locked = (): "locked" => {
    say(`  ! The vault stays locked for the service: tasks will warn "Vault is locked" and cannot use stored logins. Fix it later: put PENNY_CUA_VAULT_PASSPHRASE=... in ${steps.serviceEnvFile} (mode 600), or run penny-cua vault passwd --method keyfile, then penny-cua service restart.`);
    return "locked";
  };
  const passphrase = protection === "passphrase";
  say(`  The vault is protected by ${passphrase ? "a passphrase" : "the OS keychain"}, which the background service ${passphrase ? "cannot type" : "cannot reach"}.`);
  const options = passphrase ? ["service.env", "keyfile", "leave"] : ["keyfile", "leave"];
  const choice = await prompt.choose("How should the service open the vault?", options, passphrase ? "service.env" : "leave");
  if (choice === "leave") return locked();
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const answer = passphrase ? await prompt.secret("Vault passphrase (Enter to skip)") : "";
    if (passphrase && !answer) return locked();
    const problem = choice === "service.env" ? await steps.storeVaultPassphrase(answer) : await steps.vaultToKeyfile(passphrase ? answer : undefined);
    if (!problem) {
      say(choice === "service.env" ? `  ✔ Passphrase saved to ${steps.serviceEnvFile} (mode 600); the service reads it at start` : "  ✔ The vault now opens with a key file.\n  ! That key file sits next to the vault: anyone who can read your home directory can open it.");
      return choice === "service.env" ? "service.env" : "keyfile";
    }
    say(`  ✘ ${problem}`);
  }
  return locked();
}

/** Ask for the public address until it is valid, then save it. Blank keeps the current one. */
async function askPublicUrl(steps: SetupSteps): Promise<void> {
  const { say, prompt } = steps;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const answer = (await prompt.text("Public address other machines use to reach this server (a host like penny.example.com, or a full URL; Enter to keep local-only)", steps.publicUrl ?? "")).trim();
    if (!answer || answer === steps.publicUrl) return;
    const parsed = parseWebUrl(answer, { originOnly: true });
    if (!parsed.ok) {
      say(`  ✘ ${parsed.reason}`);
      continue;
    }
    const problems = steps.setConfigValue(["server", "publicUrl"], parsed.url);
    if (problems.length === 0) return say(`  ✔ Public address: ${parsed.url}`);
    say(showIssues(problems));
  }
  say("  Public address left unchanged.");
}

/** Ask for a client name and create a token for it. */
async function createClientToken(steps: SetupSteps, address: string): Promise<boolean> {
  const { say, prompt } = steps;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const name = (await prompt.text("Name for this client (1-80 characters)", "my-agent")).trim();
    if (name.length < 1 || name.length > 80) {
      say("  ✘ A client name needs 1 to 80 characters.");
      continue;
    }
    try {
      const { token, url } = await steps.createToken(name);
      say(`  ✔ Token for ${name} (shown once): ${token}\n    Treat it like a password: paste it only into that client's settings, never into a chat, issue or log.\n    MCP endpoint: ${url}/mcp\n    Remote access through a Cloudflare Tunnel: point the tunnel at http://${address} (docs/DEPLOYMENT.md)`);
      return true;
    } catch (err) {
      say(`  ✘ ${errorMessage(err)}`);
      return false;
    }
  }
  return false;
}

/** First-run wizard: environment, agent and login, vault, remote access, background service. Safe to run again. */
export async function runSetup(steps: SetupSteps): Promise<SetupResult> {
  const { say, prompt } = steps;
  const result: SetupResult = { vault: "skipped", service: "skipped", token: false };

  if (steps.configIssues.length > 0) {
    const blocked = await repairConfig(steps);
    if (blocked) return { ...result, blocked };
  }

  say("1/6 Environment");
  const problems = steps.problems().filter((r) => r.status === "fail");
  if (problems.length > 0) {
    say(problems.map(show).join("\n"));
    return { ...result, blocked: "Fix the problems above, then run penny-cua setup again." };
  }
  say("  ✔ Node, agent-browser and Chromium are ready");

  say("2/6 Agent");
  const agent = await prompt.choose("Which ACP agent should do the work?", steps.agentNames, steps.savedAgent() ?? steps.defaultAgent);
  result.agent = agent;
  const missing = steps.agentProblems(agent).filter((r) => r.status === "fail");
  if (missing.length > 0) {
    say(missing.map(show).join("\n"));
    return { ...result, blocked: `Install ${agent}, then run penny-cua setup again.` };
  }
  say(`  Starting ${agent} to check its login (the first start can take a minute while it downloads)…`);
  const probed = await steps.probe(agent);
  const failed = probed.find((r) => r.status === "fail");
  if (failed) {
    say(show(failed));
    return { ...result, blocked: failed.fix ?? `Log in to ${agent}, then run penny-cua setup again.` };
  }
  steps.saveAgent(agent);
  say(`  ✔ ${agent} starts and is logged in`);

  say("3/6 Vault");
  let vault = await steps.vault();
  if (vault.initialized) {
    result.vault = "kept";
    say(`  ✔ A vault already exists (protection: ${vault.protection ?? "unknown"})`);
  } else if (await prompt.confirm("Create an encrypted vault for logins, 2FA seeds and cards?", true)) {
    result.vault = (await steps.createVault()) ? "created" : "failed";
    say(result.vault === "created" ? "  ✔ Vault created" : "  ✘ Vault creation failed; run penny-cua vault init later");
    if (result.vault === "created") vault = await steps.vault();
  } else say("  Skipped. Run penny-cua vault init when you want one.");

  say("4/6 Server port");
  const address = await askPort(steps);

  say("5/6 Other agents");
  if (await prompt.confirm("Create a token so another agent (Claude Code, Cursor, ...) can hand tasks to penny-cua?", false)) {
    await askPublicUrl(steps);
    result.token = await createClientToken(steps, address);
    if (!result.token) say("  No token created. penny-cua token create <name> makes one later.");
  } else say("  Skipped. penny-cua token create <name> makes one later.");

  say("6/6 Background service");
  if (!steps.serviceSupported) {
    result.service = "unsupported";
    say("  Not supported on this system; run penny-cua serve under your own process manager.");
  } else if (await prompt.confirm("Install the service so penny-cua runs headless in the background and starts at boot?", true)) {
    try {
      if (vault.initialized) result.vaultUnlock = await prepareVault(steps, vault.protection);
      const installed = await steps.installService();
      result.service = "installed";
      say(`  ✔ Service ${installed.running ? "running" : "installed"} (${installed.unitFile})`);
      for (const note of installed.notes) say(`    ${note}`);
      if (installed.httpError) say(`  ✘ Its HTTP/MCP server did not start: ${installed.httpError}\n    penny-cua run still works; penny-cua doctor shows what to change.`);
    } catch (err) {
      result.service = "failed";
      say(`  ✘ ${errorMessage(err)}`);
    }
  } else say("  Skipped. Run penny-cua service install any time.");

  say(`\nDone. Try: penny-cua run "Open news.ycombinator.com and return the top 3 titles as JSON"`);
  return result;
}

function readlinePrompter(): Prompter & { close(): void } {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY && process.stderr.isTTY) });
  const ask = async <T>(question: string, read: (answer: string) => T | undefined, fallback: T, retry: string): Promise<T> => {
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const answer = (await rl.question(question)).trim();
      if (answer === "") return fallback;
      const value = read(answer);
      if (value !== undefined) return value;
      console.error(`  "${answer}": ${retry}`);
    }
    return fallback;
  };
  return {
    confirm: (question, fallback) =>
      ask(`${question} [${fallback ? "Y/n" : "y/N"}] `, (a) => ({ y: true, yes: true, n: false, no: false })[a.toLowerCase()], fallback, "answer y or n"),
    choose: (question, options, fallback) =>
      ask(`${question} (${options.map((o, i) => `${i + 1}) ${o}`).join(", ")}) [${fallback}] `, (a) => (options.includes(a) ? a : options[Number(a) - 1]), fallback, `choose one of: ${options.join(", ")}`),
    async text(question, fallback) {
      return (await rl.question(fallback ? `${question} [${fallback}] ` : `${question}: `)).trim() || fallback;
    },
    async secret(question) {
      process.stderr.write(`${question}: `);
      muted = true;
      try {
        return await rl.question("");
      } finally {
        muted = false;
        process.stderr.write("\n");
      }
    },
    close: () => rl.close(),
  };
}

const acceptDefaults: Prompter = {
  confirm: async (_question, fallback) => fallback,
  choose: async (_question, _options, fallback) => fallback,
  text: async (_question, fallback) => fallback,
  secret: async () => "",
};

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("setup")
    .description("First-run wizard: check the machine, pick and log in the agent, create the vault, install the background service")
    .option("-y, --yes", "accept every default without asking")
    .option("-a, --agent <name>", "agent to set up (default: the configured one)")
    .action(async (o: { yes?: boolean; agent?: string }) => {
      const loaded = load();
      const { config, paths, location } = loaded;
      const agentNames = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])];
      if (o.agent && !agentNames.includes(o.agent)) {
        console.error(`penny-cua: unknown agent "${o.agent}". Choose one of: ${agentNames.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      if (!o.yes && !process.stdin.isTTY) {
        console.error("penny-cua: setup asks questions and needs a terminal. Use --yes to accept the defaults.");
        process.exitCode = 2;
        return;
      }
      ensureDirs(paths);
      const prompter = o.yes ? undefined : readlinePrompter();
      const keychainReachable = process.platform === "darwin" && (await detectKeychain()) !== undefined;
      const childEnv = { ...process.env, PENNY_CUA_HOME: paths.home, PENNY_CUA_CONFIG: location };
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
          configIssues: (loaded.issues ?? []).filter((issue) => issue.env || issue.path.length > 0 || loaded.file),
          setConfigValue: (path, text) => (text === undefined ? saveConfigValue(location, path, undefined) : saveConfigText(location, path, text)),
          discardConfig: () => setConfigAside(location),
          publicUrl: config.server.publicUrl,
          savedAgent: () => o.agent,
          saveAgent: (agent) => void saveConfigValue(location, ["defaultAgent"], agent),
          vault: async () => {
            const info = await openVaultForCli({ paths }).info();
            return { initialized: info.initialized, ...(info.protection ? { protection: info.protection } : {}) };
          },
          createVault: async () => {
            const self = selfCommand(["vault", "init"]);
            return spawnSync(self.command, self.args, { stdio: "inherit", env: childEnv }).status === 0;
          },
          serviceEnvFile: join(paths.home, "service.env"),
          keychainReachable,
          storeVaultPassphrase: (passphrase) => storeVaultPassphrase({ vaultFile: paths.vaultFile, envFile: join(paths.home, "service.env") }, passphrase),
          vaultToKeyfile: (passphrase) => vaultToKeyfile({ vaultFile: paths.vaultFile }, passphrase),
          checkPort: async (port) => {
            const { host } = loadConfigLenient({ file: location, home: paths.home }).config.server;
            const state = readHttpState(paths.runDir);
            if ((state?.state === "listening" && state.port === port) || (await isPortFree(host, port))) return { free: true };
            const holder = await portHolder(port);
            return { free: false, ...(holder ? { holder } : {}) };
          },
          portPlan: async () => {
            const { host, port } = loadConfigLenient({ file: location, home: paths.home }).config.server;
            const state = readHttpState(paths.runDir);
            const free = (state?.state === "listening" && state.port === port) || (await isPortFree(host, port));
            return { host, port, suggested: free ? port : ((await nextFreePort(host, port)) ?? port) };
          },
          serviceSupported: process.platform === "linux" || process.platform === "darwin",
          installService: () => installService(serviceContext(loadConfigLenient({ file: location, home: paths.home }))),
          createToken: async (name) => {
            const { token } = new TokenStore(paths.tokensFile, { defaultTtlDays: config.server.tokenTtlDays }).create({ name, scopes: parseScopes("tasks") });
            return { token, url: serverBaseUrl(loadConfigLenient({ file: location, home: paths.home }).config) };
          },
          agentNames,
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
