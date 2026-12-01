import type { Command } from "commander";
import { resolveAgentBrowser } from "../../browser/binary.js";
import { allowedDomainsFromEnv } from "../../browser/domains.js";
import { rpcActions, rpcRedactor, rpcVision, runBrowserProxy } from "../../browser/proxy.js";

/** Hidden command: the stdio MCP server handed to ACP agents as "browser". */
export function register(program: Command): void {
  program
    .command("browser-mcp", { hidden: true })
    .description("Internal: redacting MCP proxy in front of agent-browser")
    .action(async () => {
      const upstream = resolveAgentBrowser();
      const endpoint = process.env["PENNY_TOOLS_ENDPOINT"];
      const token = process.env["PENNY_TOOLS_TOKEN"];
      const configFile = process.env["PENNY_BROWSER_CONFIG"];
      if (!upstream || !endpoint || !token || !configFile) {
        console.error("browser-mcp: missing agent-browser or PENNY_TOOLS_* / PENNY_BROWSER_CONFIG environment");
        process.exit(2);
      }
      const allowedDomains = allowedDomainsFromEnv(process.env["PENNY_ALLOWED_DOMAINS"]);
      await runBrowserProxy({
        upstream,
        upstreamArgs: ["--config", configFile, "mcp", "--tools", "core"],
        humanize: Boolean(process.env["PENNY_BROWSER_HUMANIZE"]),
        lean: process.env["PENNY_BROWSER_TOOLS"] !== "full",
        maxOutputChars: Number(process.env["PENNY_BROWSER_MAX_CHARS"] ?? 0),
        ...(allowedDomains ? { allowedDomains } : {}),
        redact: rpcRedactor(endpoint, token),
        onActions: rpcActions(endpoint, token),
        ...(process.env["PENNY_VISION"] ? { vision: rpcVision(endpoint, token, Boolean(process.env["PENNY_TASK_VISUAL"]), Number(process.env["PENNY_VISION_LOW_PX"] ?? 512)) } : {}),
      });
    });
}
