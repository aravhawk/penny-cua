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
import { installService, serviceStatus, type InstallResult } from "../../service/manager.js";
import { TokenStore, parseScopes } from "../../server/auth/tokens.js";
import { errorMessage } from "../../util/errors.js";
import { checkPort, nextFreePort, parsePort, portHolder, type PortCheck } from "../../util/port.js";
import { detectKeychain } from "../../vault/keychain.js";
import { selfCommand } from "../../util/self.js";
import { openVaultForCli } from "../../vault/index.js";
import { serverBaseUrl } from "./token.js";
import { serviceContext } from "./service.js";
import { createLinkCli } from "../../payments/factory.js";
import { setupPayments, type PaymentsSetupResult } from "../../payments/setup.js";
import { storeVaultPassphrase, vaultToKeyfile } from "./setup-vault.js";

export interface Prompter {
  confirm(question: string, fallback: boolean): Promise<boolean>;
  choose(question: string, options: string[], fallback: string): Promise<string>;
  text(question: string, fallback: string): Promise<string>;
  /** Ask for a secret without echoing it; undefined means the person cancelled (Ctrl-C or no terminal). */
  secret(question: string): Promise<string | undefined>;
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
  /** Create the vault; when setup chose its passphrase, hand it back so the service step need not ask again. */
  createVault(): Promise<{ created: boolean; passphrase?: string }>;
  /** Whether Link is already signed in for payments. */
  paymentsConnected(): Promise<boolean>;
  /** Install link-cli if needed and sign in to Link, narrating what the person must do. */
  setupPayments(): Promise<PaymentsSetupResult>;
  /** Where the service reads PENNY_CUA_VAULT_PASSPHRASE and other secrets from. */
  serviceEnvFile: string;
  serviceSupported: boolean;
  /** Whether a vault key kept in the OS keychain would be reachable from the background service. */
  keychainReachable: boolean;
  /** Check the passphrase opens the vault, then store it in service.env (mode 600). Returns what went wrong, or undefined. */
  storeVaultPassphrase(passphrase: string): Promise<string | undefined>;
  /** Re-protect the vault with a key file (given the passphrase when it has one). Returns what went wrong, or undefined. */
  vaultToKeyfile(passphrase: string | undefined): Promise<string | undefined>;
  installService(): Promise<InstallResult>;
  createToken(name: string): Promise<{ token: string; url: string }>;
  /** The port the server listens on now (the default when none is saved). */
  serverPort: number;
  /** Whether the server can listen on that port: it is free, or our own running service already holds it. */
  portAvailable(port: number): Promise<PortCheck>;
  /** A port typed on the command line (--port): skips the question. */
  requestedPort?: number;
  /** Where a tunnel should point for a port, such as http://127.0.0.1:8787. */
  tunnelTarget(port: number): string;
  agentNames: string[];
  defaultAgent: string;
}

export interface SetupResult {
  agent?: string;
  vault: "kept" | "created" | "skipped" | "failed";
  payments: "connected" | "pending" | "failed" | "later";
  service: "installed" | "skipped" | "unsupported" | "failed";
  /** How the background service opens the vault; "locked" means it cannot. */
  vaultUnlock?: "service.env" | "keyfile" | "keychain" | "locked";
  token: boolean;
  port?: number;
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

/** Offer a free port (the current one when it is free, else the next free one) and ask until the answer is usable. Enter takes the offer. */
async function choosePort(steps: SetupSteps): Promise<{ port: number } | { blocked: string }> {
  const { say, prompt } = steps;
  const current = await steps.portAvailable(steps.serverPort);
  const suggested = current.ok ? steps.serverPort : await nextFreePort(steps.serverPort + 1, (p) => steps.portAvailable(p));
  let port = suggested;
  if (steps.requestedPort !== undefined) {
    const free = await steps.portAvailable(steps.requestedPort);
    if (!free.ok) return { blocked: `--port: ${free.reason}. Pick another port, or leave --port out to be offered a free one.` };
    port = steps.requestedPort;
  } else {
    if (!current.ok) say(`  Port ${steps.serverPort} is taken on this machine${current.holder ? ` (by ${current.holder})` : ""}; suggesting ${suggested}.`);
    let chosen = false;
    for (let attempt = 0; attempt < MAX_TRIES && !chosen; attempt++) {
      const parsed = parsePort(await prompt.text("Port for the server (it listens on this machine only; a tunnel connects to it)", String(suggested)));
      const free = parsed.ok ? await steps.portAvailable(parsed.port) : parsed;
      if (parsed.ok && free.ok) {
        port = parsed.port;
        chosen = true;
      } else say(`  ✘ ${"reason" in free ? free.reason : ""}`);
    }
    if (!chosen) say(`  Using ${suggested}.`);
  }
  if (port !== steps.serverPort) {
    const problems = steps.setConfigValue(["server", "port"], String(port));
    if (problems.length > 0) return { blocked: `Could not save the port: ${showIssues(problems).trim()}` };
  }
  say(`  ✔ Port ${port}`);
  return { port };
}

/** A background service cannot type a passphrase or (usually) reach the OS keychain: make sure it can open the vault, or say plainly that it cannot. */
async function prepareVault(steps: SetupSteps, protection: string | undefined, known: string | undefined): Promise<NonNullable<SetupResult["vaultUnlock"]>> {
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
  const apply = (answer: string): Promise<string | undefined> => (choice === "service.env" ? steps.storeVaultPassphrase(answer) : steps.vaultToKeyfile(passphrase ? answer : undefined));
  const done = (): NonNullable<SetupResult["vaultUnlock"]> => {
    say(choice === "service.env" ? `  ✔ Passphrase saved to ${steps.serviceEnvFile} (mode 600); the service reads it at start` : "  ✔ The vault now opens with a key file.\n  ! That key file sits next to the vault: anyone who can read your home directory can open it.");
    return choice === "service.env" ? "service.env" : "keyfile";
  };
  if (known !== undefined && !(await apply(known))) return done();
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    let answer = "";
    if (passphrase) {
      for (;;) {
        const typed = await prompt.secret("Vault passphrase (type skip or press Ctrl-C to leave the vault locked)");
        if (typed === undefined || typed.trim().toLowerCase() === "skip") return locked();
        if (typed) {
          answer = typed;
          break;
        }
        say("  A passphrase is needed for the service to open the vault. Type it, or type skip to leave the vault locked.");
      }
    }
    const problem = await apply(answer);
    if (!problem) return done();
    say(`  ✘ ${problem}`);
  }
  return locked();
}

/** Ask for a client name and create a token for it. */
async function createClientToken(steps: SetupSteps, port: number): Promise<boolean> {
  const { say, prompt } = steps;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const name = (await prompt.text("Name for this client (1-80 characters)", "my-agent")).trim();
    if (name.length < 1 || name.length > 80) {
      say("  ✘ A client name needs 1 to 80 characters.");
      continue;
    }
    try {
      const { token, url } = await steps.createToken(name);
      say(`  ✔ Token for ${name} (shown once): ${token}\n    Treat it like a password: paste it only into that client's settings, never into a chat, issue or log.\n    MCP endpoint: ${url}/mcp\n    Remote access: point your Cloudflare Tunnel hostname at ${steps.tunnelTarget(port)} (docs/DEPLOYMENT.md)`);
      return true;
    } catch (err) {
      say(`  ✘ ${errorMessage(err)}`);
      return false;
    }
  }
  return false;
}

/** First-run wizard: environment, agent and login, vault, payments, port, remote access, background service. Safe to run again. */
export async function runSetup(steps: SetupSteps): Promise<SetupResult> {
  const { say, prompt } = steps;
  const result: SetupResult = { vault: "skipped", payments: "later", service: "skipped", token: false };

  if (steps.configIssues.length > 0) {
    const blocked = await repairConfig(steps);
    if (blocked) return { ...result, blocked };
  }

  say("1/7 Environment");
  const problems = steps.problems().filter((r) => r.status === "fail");
  if (problems.length > 0) {
    say(problems.map(show).join("\n"));
    return { ...result, blocked: "Fix the problems above, then run penny-cua setup again." };
  }
  say("  ✔ Node, agent-browser and Chromium are ready");

  say("2/7 Agent");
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

  say("3/7 Vault");
  let vault = await steps.vault();
  let createdPassphrase: string | undefined;
  if (vault.initialized) {
    result.vault = "kept";
    say(`  ✔ A vault already exists (protection: ${vault.protection ?? "unknown"})`);
  } else if (await prompt.confirm("Create an encrypted vault for logins and 2FA seeds?", true)) {
    say("  The background service starts without you at the keyboard, so it will need this vault unlocked; setup asks how to do that before it installs the service.");
    const created = await steps.createVault();
    createdPassphrase = created.passphrase;
    result.vault = created.created ? "created" : "failed";
    say(result.vault === "created" ? "  ✔ Vault created" : "  ✘ Vault creation failed; run penny-cua vault init later");
    if (result.vault === "created") vault = await steps.vault();
  } else say("  Skipped. Run penny-cua vault init when you want one.");

  say("4/7 Payments");
  if (await steps.paymentsConnected()) {
    result.payments = "connected";
    say("  ✔ Link is already signed in");
  } else if ((await prompt.choose("Set up payments with Stripe Link now, or later? (penny-cua never stores a card; every payment is approved in the Link app)", ["now", "later"], "later")) === "now") {
    const linked = await steps.setupPayments();
    result.payments = linked.status;
    if (linked.status !== "connected") say(`  ✘ ${linked.detail ?? "Payments are not set up."}\n    penny-cua payments setup tries again any time.`);
  } else say("  Later. Run penny-cua payments setup any time; tasks will not offer payments until then.");

  say("5/7 Port");
  const chosen = await choosePort(steps);
  if ("blocked" in chosen) return { ...result, blocked: chosen.blocked };
  result.port = chosen.port;

  say("6/7 Other agents");
  if (await prompt.confirm("Create a token so another agent (Claude Code, Cursor, ...) can hand tasks to penny-cua?", false)) {
    await askPublicUrl(steps);
    result.token = await createClientToken(steps, chosen.port);
    if (!result.token) say("  No token created. penny-cua token create <name> makes one later.");
  } else say("  Skipped. penny-cua token create <name> makes one later.");

  say("7/7 Background service");
  if (!steps.serviceSupported) {
    result.service = "unsupported";
    say("  Not supported on this system; run penny-cua serve under your own process manager.");
  } else if (await prompt.confirm("Install the service so penny-cua runs headless in the background and starts at boot?", true)) {
    try {
      if (vault.initialized) result.vaultUnlock = await prepareVault(steps, vault.protection, createdPassphrase);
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
      const cancel = new AbortController();
      const onSigint = (): void => cancel.abort();
      rl.once("SIGINT", onSigint);
      try {
        return await rl.question("", { signal: cancel.signal });
      } catch {
        return undefined;
      } finally {
        rl.off("SIGINT", onSigint);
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
  secret: async () => undefined,
};

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("setup")
    .description("First-run wizard: check the machine, pick and log in the agent, create the vault, install the background service")
    .option("-y, --yes", "accept every default without asking")
    .option("-a, --agent <name>", "agent to set up (default: the configured one)")
    .option("-p, --port <n>", "port for the server (default: ask, suggesting a free one)")
    .action(async (o: { yes?: boolean; agent?: string; port?: string }) => {
      const loaded = load();
      const { config, paths, location } = loaded;
      const agentNames = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])];
      if (o.agent && !agentNames.includes(o.agent)) {
        console.error(`penny-cua: unknown agent "${o.agent}". Choose one of: ${agentNames.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      const requested = o.port === undefined ? undefined : parsePort(o.port);
      if (requested && !requested.ok) {
        console.error(`penny-cua: --port: ${requested.reason}`);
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
            const askFirst = prompter !== undefined && !(await openVaultForCli({ paths }).info()).keychain && !process.env["PENNY_CUA_VAULT_PASSPHRASE"];
            let passphrase: string | undefined;
            for (let attempt = 0; askFirst && attempt < MAX_TRIES && passphrase === undefined; attempt++) {
              const first = await prompter.secret("New vault passphrase (at least 8 characters)");
              if (first === undefined) break;
              if (first.length < 8) console.error("  Passphrase must be at least 8 characters");
              else if ((await prompter.secret("Repeat passphrase")) === first) passphrase = first;
              else console.error("  Passphrases do not match");
            }
            const env = passphrase === undefined ? childEnv : { ...childEnv, PENNY_CUA_VAULT_PASSPHRASE: passphrase };
            const created = spawnSync(self.command, self.args, { stdio: "inherit", env }).status === 0;
            return { created, ...(created && passphrase !== undefined ? { passphrase } : {}) };
          },
          paymentsConnected: async () => (await createLinkCli(config).authStatus().catch(() => ({ authenticated: false }))).authenticated,
          setupPayments: () => setupPayments({ config, say: (text) => console.log(text) }),
          keychainReachable,
          storeVaultPassphrase: (passphrase) => storeVaultPassphrase({ vaultFile: paths.vaultFile, envFile: join(paths.home, "service.env") }, passphrase),
          vaultToKeyfile: (passphrase) => vaultToKeyfile({ vaultFile: paths.vaultFile }, passphrase),
          serviceEnvFile: join(paths.home, "service.env"),
          serviceSupported: process.platform === "linux" || process.platform === "darwin",
          installService: () => installService(serviceContext(loadConfigLenient({ file: location, home: paths.home }))),
          createToken: async (name) => {
            const { token } = new TokenStore(paths.tokensFile, { defaultTtlDays: config.server.tokenTtlDays }).create({ name, scopes: parseScopes("tasks") });
            return { token, url: serverBaseUrl(loadConfigLenient({ file: location, home: paths.home }).config) };
          },
          agentNames,
          defaultAgent: config.defaultAgent,
          serverPort: config.server.port,
          ...(requested?.ok ? { requestedPort: requested.port } : {}),
          portAvailable: async (port) => {
            const own = await serviceStatus(serviceContext(loaded)).catch(() => undefined);
            if (own?.running && !own.httpError && port === config.server.port) return { ok: true };
            const check = await checkPort(port, config.server.host);
            const holder = check.ok ? undefined : await portHolder(port);
            return check.ok || !holder ? check : { ...check, holder };
          },
          tunnelTarget: (port) => `http://${["0.0.0.0", "::"].includes(config.server.host) ? "127.0.0.1" : config.server.host}:${port}`,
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
