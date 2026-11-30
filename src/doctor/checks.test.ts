import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { paths } from "../config/paths.js";
import { checkAgent, checkPort, checkRuntime, checkServer, checkService, checkVaultForService, formatDoctor, probeAgent, runDoctor } from "./checks.js";
import { clearHttpState, writeHttpState } from "../service/http-state.js";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("doctor", () => {
  it("runtime check passes on supported Node", () => {
    expect(checkRuntime().find((c) => c.id === "node")?.status).toBe("pass");
  });
  it("fails when the agent binary is missing", () => {
    const res = checkAgent(configSchema.parse({}), () => ({ command: "definitely-not-a-real-binary", args: ["acp"] }));
    expect(res[0]?.status).toBe("fail");
    expect(res[0]?.fix).toMatch(/cmd login/);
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
});
