import { afterEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../config/schema.js";
import { paths } from "../config/paths.js";
import { makeFakeLink, type FakeLink } from "../../tests/helpers/link.js";
import { LinkCli } from "../payments/link-cli.js";
import { checkAgent, checkPayments, checkPort, checkRuntime, checkServer, checkService, checkVaultForService, formatDoctor, probeAgent, runDoctor } from "./checks.js";
import { clearHttpState, writeHttpState } from "../service/http-state.js";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

describe("doctor", () => {
  it("runtime check passes on supported Node", () => {
    expect(checkRuntime().find((c) => c.id === "node")?.status).toBe("pass");
  });
  it("rejects Node 25 and recommends Node 26", () => {
    vi.stubGlobal("process", { ...process, versions: { ...process.versions, node: "25.0.0" } });
    try {
      expect(checkRuntime().find((c) => c.id === "node")).toMatchObject({ status: "fail", fix: expect.stringContaining("Node 26+") });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("fails when the agent binary is missing", () => {
    const res = checkAgent(configSchema.parse({}), () => ({ command: "definitely-not-a-real-binary", args: ["acp"] }));
    expect(res[0]?.status).toBe("fail");
    expect(res[0]?.fix).toMatch(/cmd login/);
  });
  it("shows the pinned model, how vision looks and how escalation retries for command-code", () => {
    const res = checkAgent(configSchema.parse({}), () => ({ command: "node", args: ["acp"], model: "deepseek/deepseek-v4.1-flash" }));
    expect(res.find((r) => r.id === "model")?.detail).toContain("deepseek/deepseek-v4.1-flash (pinned");
    expect(res.find((r) => r.id === "model")?.detail).toContain("1017");
    expect(res.find((r) => r.id === "vision")?.detail).toContain("the agent's own model (deepseek/deepseek-v4.1-flash), a 512px annotated screenshot");
    expect(res.find((r) => r.id === "escalation")?.detail).toContain("deepseek/deepseek-v4.1-flash at max effort for 8 steps");
  });
  it("requires tokens when a public URL is set", () => {
    const home = mkdtempSync(join(tmpdir(), "doc-"));
    const res = checkServer(configSchema.parse({ server: { publicUrl: "https://x.example.com" } }), paths(home));
    expect(res.some((r) => r.id === "tokens" && r.status === "fail")).toBe(true);
  });
  it("formats a summary", () => {
    expect(formatDoctor([{ id: "a", title: "A", status: "fail", detail: "bad", fix: "do x" }])).toMatch(/must be fixed/);
  });
  it("probes an ACP agent over stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-"));
    const script = join(dir, "agent.mjs");
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  const out = (r) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...r }) + "\\n");
  if (m.method === "initialize") out({ result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.2" }, agentCapabilities: { loadSession: true } } });
  if (m.method === "session/new") out({ error: { code: -32000, message: "auth required" } });
});`,
    );
    const res = await probeAgent({ command: process.execPath, args: [script] }, 10_000);
    expect(res.map((r) => r.id)).toEqual(["agent-probe", "agent-auth"]);
    expect(res[0]?.detail).toMatch(/fake 1.2/);
    expect(res[1]?.status).toBe("fail");
  });

  describe("the server port", () => {
    const setup = () => {
      const p = paths(mkdtempSync(join(tmpdir(), "doc-port-")));
      mkdirSync(p.runDir, { recursive: true });
      return p;
    };
    const config = configSchema.parse({});

    it("passes when the port is free", async () => {
      const [res] = await checkPort(config, setup(), { available: async () => ({ ok: true }) });
      expect(res).toMatchObject({ status: "pass", detail: "127.0.0.1:8788 is free" });
    });

    it("fails when something else holds it, naming it and the next free port", async () => {
      const [res] = await checkPort(config, setup(), { available: async (p) => (p === 8788 ? { ok: false, reason: "in use" } : { ok: true }), holder: async () => "node /home/pi/cc-mcp/dist/index.js (pid 812)" });
      expect(res).toMatchObject({ status: "fail" });
      expect(res?.detail).toBe("127.0.0.1:8788 is already in use by node /home/pi/cc-mcp/dist/index.js (pid 812)");
      expect(res?.fix).toContain("8789");
    });

    it("passes when it is our own daemon that holds it", async () => {
      const p = setup();
      writeHttpState(p.runDir, { state: "listening", host: "127.0.0.1", port: 8788 });
      const [res] = await checkPort(config, p, { available: async () => ({ ok: false, reason: "in use" }) });
      expect(res).toMatchObject({ status: "pass" });
      expect(res?.detail).toContain("penny-cua");
    });

    it("fails with the daemon's own explanation when it could not start its HTTP server", async () => {
      const p = setup();
      writeHttpState(p.runDir, { state: "failed", host: "127.0.0.1", port: 8788, error: "port 8788 is already in use by node (pid 812)" });
      const [res] = await checkPort(config, p, { available: async () => ({ ok: false, reason: "in use" }) });
      expect(res).toMatchObject({ status: "fail", detail: "port 8788 is already in use by node (pid 812)" });
      clearHttpState(p.runDir);
    });
  });

  it("still runs every check when the service state cannot be read at all", async () => {
    const results = await runDoctor({ config: configSchema.parse({}), paths: paths(mkdtempSync(join(tmpdir(), "doc-run-"))), serviceStatus: () => { throw new Error("The service needs the built CLI"); } }, () => ({ command: "definitely-not-a-real-binary", args: [] }));
    expect(results.find((r) => r.id === "service")?.detail).toContain("needs the built CLI");
    expect(results.some((r) => r.id === "port")).toBe(true);
  });

  it("fails the service check when it runs without its HTTP server", async () => {
    const status = { supported: true, installed: true, running: true, enabled: true, healthy: false, httpError: "port 8788 is already in use", unitFile: "/u", detail: "running, but its HTTP server is not listening: port 8788 is already in use" };
    const [res] = await checkService(async () => status);
    expect(res).toMatchObject({ status: "fail" });
    expect(res?.fix).toContain("penny-cua run still works");
  });

  describe("a vault under the service", () => {
    const setup = (protection: string, env?: string) => {
      const p = paths(mkdtempSync(join(tmpdir(), "doc-vault-")));
      mkdirSync(p.vaultDir, { recursive: true });
      writeFileSync(p.vaultFile, JSON.stringify({ protection }));
      if (env !== undefined) writeFileSync(join(p.home, "service.env"), env);
      return p;
    };

    it("fails for a passphrase vault the service has no passphrase for", () => {
      const [res] = checkVaultForService(setup("passphrase"), true);
      expect(res).toMatchObject({ status: "fail" });
      expect(res?.detail).toContain("Vault is locked");
    });

    it("passes once service.env holds the passphrase", () => {
      expect(checkVaultForService(setup("passphrase", "PENNY_CUA_VAULT_PASSPHRASE='x y z'\n"), true)[0]).toMatchObject({ status: "pass" });
    });

    it("says nothing without a service, without a vault, or for a key file", () => {
      expect(checkVaultForService(setup("passphrase"), false)).toEqual([]);
      expect(checkVaultForService(paths(mkdtempSync(join(tmpdir(), "doc-none-"))), true)).toEqual([]);
      expect(checkVaultForService(setup("keyfile"), true)).toEqual([]);
    });

    it("warns for a keychain vault on Linux only", () => {
      expect(checkVaultForService(setup("keychain"), true, "linux")[0]).toMatchObject({ status: "warn" });
      expect(checkVaultForService(setup("keychain"), true, "darwin")).toEqual([]);
    });
  });

  describe("payments", () => {
    let fl: FakeLink | undefined;
    afterEach(() => fl?.cleanup());
    const home = () => paths(mkdtempSync(join(tmpdir(), "doc-pay-")));
    const withSession = (p: ReturnType<typeof paths>) => {
      mkdirSync(dirname(p.linkAuthFile), { recursive: true });
      writeFileSync(p.linkAuthFile, "{}");
    };

    it("stays quiet and informational until payments are set up", async () => {
      const [res, ...rest] = await checkPayments(configSchema.parse({}), home());
      expect(res).toMatchObject({ id: "payments", status: "info" });
      expect(res?.detail).toMatch(/penny-cua payments setup/);
      expect(rest).toEqual([]);
    });

    it("shows the login and the limits left", async () => {
      const p = home();
      withSession(p);
      fl = makeFakeLink();
      const [res] = await checkPayments(configSchema.parse({ payments: { test: true } }), p, fl.cli);
      expect(res).toMatchObject({ status: "pass" });
      expect(res?.detail).toBe("signed in (link-cli 1.6.0); 500.00 per payment, 500.00 left today; test mode, nothing is charged");
    });

    it("warns when link-cli is missing, signed out or the account is outside the US and Canada", async () => {
      const p = home();
      withSession(p);
      const gone = new LinkCli({ binary: "/nonexistent/link-cli", authFile: p.linkAuthFile });
      expect(await checkPayments(configSchema.parse({}), p, gone)).toMatchObject([{ status: "warn", fix: "penny-cua payments setup" }]);
      fl = makeFakeLink({ authenticated: false });
      expect((await checkPayments(configSchema.parse({}), p, fl.cli))[0]).toMatchObject({ status: "warn", detail: expect.stringContaining("not signed in") });
      fl.patch({ authenticated: true, userInfo: { address: { country: "fr" } } });
      const results = await checkPayments(configSchema.parse({}), p, fl.cli);
      expect(results.map((r) => r.id)).toEqual(["payments", "payments-country"]);
      expect(results[1]?.detail).toMatch(/this account is in FR/);
    });

    it("is part of the full doctor run", async () => {
      const results = await runDoctor({ config: configSchema.parse({}), paths: home() }, () => ({ command: "definitely-not-a-real-binary", args: [] }));
      expect(results.some((r) => r.id === "payments")).toBe(true);
    });
  });
});
