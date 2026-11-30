import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ToolDefinition } from "../../types.js";
import { silentLogger } from "../../util/logger.js";
import { SecretRedactor } from "../../util/redact.js";
import { createRelayServer, rpcRequest } from "./relay.js";
import { ToolsRpcServer } from "./rpc-server.js";

const echo: ToolDefinition = {
  name: "echo",
  description: "Echo text",
  input: { text: z.string(), times: z.number().int().optional() },
  handler: async (args) => ({ content: [{ type: "text", text: String(args["text"]) }] }),
};
const boom: ToolDefinition = {
  name: "boom",
  description: "Always fails",
  input: {},
  handler: async () => {
    throw new Error("exploded with hunter2-secret");
  },
};

let server: ToolsRpcServer;
let redactor: SecretRedactor;
let tokenA: string;
let tokenB: string;

beforeEach(async () => {
  server = new ToolsRpcServer(silentLogger);
  await server.start();
  redactor = new SecretRedactor();
  redactor.add("hunter2-secret");
  tokenA = server.issueToken("task_a", redactor);
  tokenB = server.issueToken("task_b", redactor);
  server.setTools("task_a", [echo, boom]);
  server.setTools("task_b", []);
});
afterEach(() => server.stop());

const call = (token: string, path: string, body?: unknown) => rpcRequest<Record<string, unknown>>(server.endpoint, token, body === undefined ? "GET" : "POST", path, body);

describe("ToolsRpcServer", () => {
  it("binds loopback only", () => {
    expect(server.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("lists tools as JSON schema, scoped per task token", async () => {
    const { tools } = (await call(tokenA, "/tools")) as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required: string[] } }> };
    expect(tools.map((t) => t.name)).toEqual(["echo", "boom"]);
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {})).toEqual(["text", "times"]);
    expect(tools[0]?.inputSchema.required).toEqual(["text"]);
    expect(((await call(tokenB, "/tools")) as { tools: unknown[] }).tools).toEqual([]);
  });

  it("passes the extra actions of a batch to the task's listener, and only that task's", async () => {
    const seen: number[] = [];
    server.setActionListener("task_a", (extra) => seen.push(extra));
    await call(tokenA, "/actions", { extra: 4 });
    await call(tokenA, "/actions", { extra: -2 });
    await call(tokenB, "/actions", { extra: 9 });
    await expect(call(tokenA, "/actions", { extra: "many" })).rejects.toThrow(/400/);
    expect(seen).toEqual([4, 0]);
  });

  it("rejects missing, wrong and revoked tokens", async () => {
    await expect(call("nope", "/tools")).rejects.toThrow(/401/);
    server.revoke("task_a");
    await expect(call(tokenA, "/tools")).rejects.toThrow(/401/);
    await expect(call(tokenB, "/call", { name: "echo", arguments: { text: "x" } })).resolves.toMatchObject({ isError: true });
  });

  it("rejects browser-originated and rebinding requests", async () => {
    const send = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const url = new URL(server.endpoint);
        const req = request({ host: url.hostname, port: url.port, path: "/tools", headers: { authorization: `Bearer ${tokenA}`, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await send({})).toBe(200);
    expect(await send({ origin: "https://evil.example" })).toBe(403);
    expect(await send({ host: "evil.example" })).toBe(403);
  });

  it("calls tools with validated arguments", async () => {
    expect(await call(tokenA, "/call", { name: "echo", arguments: { text: "hi" } })).toEqual({ content: [{ type: "text", text: "hi" }] });
    const invalid = await call(tokenA, "/call", { name: "echo", arguments: { text: 5 } });
    expect(invalid).toMatchObject({ isError: true });
    expect(JSON.stringify(invalid)).toContain("Invalid arguments for echo");
    const unknown = await call(tokenA, "/call", { name: "nope" });
    expect(JSON.stringify(unknown)).toContain("Unknown tool");
  });

  it("redacts tool results and errors", async () => {
    const result = await call(tokenA, "/call", { name: "echo", arguments: { text: "pw=hunter2-secret" } });
    expect(JSON.stringify(result)).not.toContain("hunter2-secret");
    const failed = await call(tokenA, "/call", { name: "boom", arguments: {} });
    expect(failed).toMatchObject({ isError: true });
    expect(JSON.stringify(failed)).not.toContain("hunter2-secret");
  });

  it("serves /redact with the task redactor", async () => {
    expect(await call(tokenA, "/redact", { text: "a hunter2-secret b" })).toEqual({ text: "a [REDACTED] b" });
    await expect(call(tokenA, "/redact", { text: 5 })).rejects.toThrow(/400/);
    await expect(call(tokenA, "/nothing", {})).rejects.toThrow(/404/);
  });
});

describe("relay", () => {
  it("exposes the task tools over MCP and forwards calls", async () => {
    const relay = createRelayServer({ endpoint: server.endpoint, token: tokenA });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await relay.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(["echo", "boom"]);
    expect(listed.tools[0]?.inputSchema.type).toBe("object");
    const ok = await client.callTool({ name: "echo", arguments: { text: "relayed" } });
    expect(ok.content).toEqual([{ type: "text", text: "relayed" }]);
    const bad = await client.callTool({ name: "boom", arguments: {} });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("returns an error result when the daemon is unreachable", async () => {
    const relay = createRelayServer({ endpoint: "http://127.0.0.1:1", token: "x" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await relay.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const res = await client.callTool({ name: "echo", arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("unavailable");
    await client.close();
  });
});
