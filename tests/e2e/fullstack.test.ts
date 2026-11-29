import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type App } from "../../src/app.js";
import { findChrome, resolveAgentBrowser } from "../../src/browser/binary.js";
import { ensureDirs } from "../../src/config/load.js";
import { paths as makePaths } from "../../src/config/paths.js";
import { configSchema } from "../../src/config/schema.js";
import { createVault } from "../../src/vault/index.js";
import { silentLogger } from "../../src/util/logger.js";
import { mockAgentConfig, readMockLog, type MockScript } from "../helpers/mock-acp-agent.js";

const PASSWORD = "Tr0ub4dor&3-penny-secret";

const hasBrowser = Boolean(resolveAgentBrowser() && findChrome(configSchema.parse({})));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe.skipIf(!hasBrowser)("full stack: engine + ACP + redacting browser proxy + vault + HITL", () => {
  let home: string;
  let site: Server;
  let url: string;
  let app: App;
  let secretId: string;
  let logFile: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "penny-e2e-"));
    logFile = join(home, "mock.log");
    process.env["PENNY_CUA_VAULT_PASSPHRASE"] = "e2e-passphrase-123";
    site = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end('<html><title>Login</title><body><form><input type=email placeholder=Email><input type=password placeholder=Password><button type=button>Go</button></form></body></html>');
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;

    const paths = makePaths(home);
    ensureDirs(paths);
    const vault = createVault({ file: paths.vaultFile, keychain: false, kdf: { opslimit: 1, memlimit: 8 * 1024 * 1024 } });
    await vault.init({ type: "passphrase", passphrase: "e2e-passphrase-123", kdf: { opslimit: 1, memlimit: 8 * 1024 * 1024 } });
    const preview = await vault.add({ kind: "login", label: "Local site", site: "127.0.0.1", fields: { username: "arav@example.com", password: PASSWORD } });
    secretId = preview.id;
    vault.lock();

    const script: MockScript = {
      logFile,
      turns: [
        [
          { call: "browser.agent_browser_open", args: { url } },
          { call: "browser.agent_browser_snapshot", args: { interactive: true } },
          { call: "penny.vault_search", args: { site: "127.0.0.1" } },
          { call: "penny.fill_secret", args: { secret_id: secretId, field: "password", selector: "@e2" } },
          { call: "browser.agent_browser_eval", args: { script: "document.querySelector('input[type=password]').value" } },
          { call: "penny.ask_human", args: { kind: "code", prompt: "Enter the SMS code" } },
          { call: "penny.finish_task", args: { outcome: "success", summary: "Logged in", data: { ok: true } } },
        ],
      ],
    };
    const config = configSchema.parse({
      defaultAgent: "mock",
      agents: { mock: mockAgentConfig(script) },
      browser: { headless: true, args: process.env["CI"] ? ["--no-sandbox"] : [] },
      desktop: { enabled: false },
      limits: { timeoutSec: 120 },
    });
    app = await createApp({ config, paths, logger: silentLogger });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    site?.close();
    delete process.env["PENNY_CUA_VAULT_PASSPHRASE"];
    rmSync(home, { recursive: true, force: true });
  });

  it("completes a login task without ever exposing the password to the agent, events, or disk", async () => {
    const task = await app.engine.startTask({ prompt: "Sign in to the local site", startUrl: url });
    const waiting = await app.engine.waitTask(task.id, { timeoutMs: 90_000, until: "done_or_question" });
    expect(waiting.error ?? waiting.status).toBe("waiting_input");
    expect(waiting.pendingQuestion?.kind).toBe("code");

    await app.engine.answerQuestion(task.id, waiting.pendingQuestion!.id, { value: "123456", by: "test" });
    const done = await app.engine.waitTask(task.id, { timeoutMs: 60_000 });
    expect(done.status).toBe("succeeded");
    expect(done.result?.data).toEqual({ ok: true });

    const log = readMockLog(logFile);
    const results = log.filter((e) => e.type === "toolResult");
    const fill = results.find((e) => e.call === "penny.fill_secret");
    expect(fill?.isError, JSON.stringify(results)).toBe(false);
    const evalResult = results.find((e) => e.call === "browser.agent_browser_eval");
    expect(String(evalResult?.text)).toContain("[REDACTED]");
    expect(JSON.stringify(log)).not.toContain(PASSWORD);

    const taskDir = join(app.paths.tasksDir, task.id);
    for (const file of walk(taskDir)) {
      if (/\.(png|jpg)$/.test(file)) continue;
      expect(readFileSync(file, "utf8")).not.toContain(PASSWORD);
    }
    expect(done.usage.toolCalls).toBeGreaterThanOrEqual(5);
  }, 150_000);
});
