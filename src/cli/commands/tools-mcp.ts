import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Command } from "commander";
import { createRelayServer } from "../../engine/tools/relay.js";

/** Register `penny-cua tools-mcp`: the stdio MCP relay the ACP agent launches for the "penny" tools. */
export function register(program: Command): void {
  program
    .command("tools-mcp", { hidden: true })
    .description("Internal: stdio MCP server that relays penny tools to the running task (PENNY_TOOLS_ENDPOINT, PENNY_TOOLS_TOKEN)")
    .action(async () => {
      const endpoint = process.env["PENNY_TOOLS_ENDPOINT"];
      const token = process.env["PENNY_TOOLS_TOKEN"];
      if (!endpoint || !token) {
        console.error("tools-mcp: PENNY_TOOLS_ENDPOINT and PENNY_TOOLS_TOKEN must be set");
        process.exitCode = 1;
        return;
      }
      const server = createRelayServer({ endpoint, token });
      await server.connect(new StdioServerTransport());
      await new Promise<void>((resolve) => {
        process.stdin.once("close", resolve);
        process.stdin.once("end", resolve);
      });
      await server.close();
    });
}
