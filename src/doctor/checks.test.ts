import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { paths } from "../config/paths.js";
import { checkAgent, checkRuntime, checkServer, formatDoctor, probeAgent } from "./checks.js";
import { writeFileSync, mkdtempSync } from "node:fs";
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
});
