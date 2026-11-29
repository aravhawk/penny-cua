/** Test entry point for the stdio relay (the CLI wires the same code to `penny-cua tools-mcp`). */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRelayServer } from "../../src/engine/tools/relay.js";

const endpoint = process.env["PENNY_TOOLS_ENDPOINT"];
const token = process.env["PENNY_TOOLS_TOKEN"];
if (!endpoint || !token) {
  console.error("PENNY_TOOLS_ENDPOINT and PENNY_TOOLS_TOKEN are required");
  process.exit(1);
}
await createRelayServer({ endpoint, token }).connect(new StdioServerTransport());
