import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { FakeEngine, FakeVault, jsonOf } from "../../tests/server/harness.js";
import { silentLogger } from "../util/logger.js";
import { createMcpServer } from "./mcp.js";

describe("createMcpServer (transport independent, as used by stdio)", () => {
  it("gives an admin principal every tool and attributes tasks to its name", async () => {
    const engine = new FakeEngine();
    const server = createMcpServer({ engine, vault: new FakeVault(), logger: silentLogger, principal: { id: "local", name: "stdio", scopes: ["admin"] } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["start_task", "wait_task", "vault_list", "vault_show", "vault_add", "vault_update", "vault_remove"]));
    const started = jsonOf(await client.callTool({ name: "start_task", arguments: { prompt: "hi" } }));
    expect(engine.tasks.get(started.id)?.clientId).toBe("stdio");
    await client.close();
  });

  it("omits vault tools when no vault is configured", async () => {
    const server = createMcpServer({ engine: new FakeEngine(), logger: silentLogger, principal: { id: "local", name: "stdio", scopes: ["admin"] } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    expect((await client.listTools()).tools.some((t) => t.name.startsWith("vault_"))).toBe(false);
    await client.close();
  });
});
