import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Command } from "commander";
import { z } from "zod";
import { silentLogger } from "../../util/logger.js";
import { SecretRedactor } from "../../util/redact.js";
import { ToolsRpcServer } from "../../engine/tools/rpc-server.js";
import { tsxImportUrl } from "../../../tests/helpers/mock-acp-agent.js";
import { register } from "./tools-mcp.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tests", "helpers", "tools-mcp-cli.ts");
let server: ToolsRpcServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

describe("tools-mcp command", () => {
  it("is registered as a hidden command", () => {
    const program = new Command();
    register(program);
    const cmd = program.commands.find((c) => c.name() === "tools-mcp");
    expect(cmd).toBeDefined();
    expect(program.helpInformation()).not.toContain("tools-mcp");
  });

  it("serves the task's tools over stdio when launched like an ACP agent would", async () => {
    server = new ToolsRpcServer(silentLogger);
    await server.start();
    const token = server.issueToken("task_1", new SecretRedactor());
    server.setTools("task_1", [{ name: "hello", description: "Say hello", input: { who: z.string() }, handler: async (args) => ({ content: [{ type: "text", text: `hello ${String(args["who"])}` }] }) }]);
    const env = { ...(process.env as Record<string, string>), PENNY_TOOLS_ENDPOINT: server.endpoint, PENNY_TOOLS_TOKEN: token };
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", tsxImportUrl(), SCRIPT], env, stderr: "ignore" }));
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["hello"]);
    expect((await client.callTool({ name: "hello", arguments: { who: "world" } })).content).toEqual([{ type: "text", text: "hello world" }]);
    await client.close();
  });

  it("exits with an error when the endpoint variables are missing", async () => {
    const { spawnSync } = await import("node:child_process");
    const env = { ...process.env };
    delete env["PENNY_TOOLS_ENDPOINT"];
    delete env["PENNY_TOOLS_TOKEN"];
    const res = spawnSync(process.execPath, ["--import", tsxImportUrl(), SCRIPT], { env, encoding: "utf8" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("PENNY_TOOLS_ENDPOINT");
  });
});
