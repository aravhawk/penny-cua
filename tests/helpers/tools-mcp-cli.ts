/** Runs the real `tools-mcp` command through commander, as `penny-cua tools-mcp` does. */
import { Command } from "commander";
import { register } from "../../src/cli/commands/tools-mcp.js";

const program = new Command("penny-cua");
register(program);
await program.parseAsync(["node", "penny-cua", "tools-mcp"]);
