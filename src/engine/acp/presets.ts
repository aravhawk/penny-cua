import { agentConfig, type AgentConfig, type Config } from "../../config/schema.js";
import { InvalidInputError } from "../../util/errors.js";

type Preset = Partial<AgentConfig>;

/**
 * Built-in launch recipes for common ACP agents. User config under `agents.<name>` is merged
 * over these (scalars replace, `env` is merged key by key), so a preset can be tweaked or a
 * brand-new agent defined with just `command`.
 *
 * Verified Nov 2026: `cmd acp` (command-code 1.93), `@agentclientprotocol/claude-agent-acp` and
 * `@agentclientprotocol/codex-acp` (the `@zed-industries/*` packages are deprecated aliases).
 * `fx acp` verified Dec 2026 against fx 0.0.21 on Token Pass: handshake, model selection, a browser task.
 * `opencode acp` is taken from the opencode docs and was not exercised here. Order matters: it is the order `setup` offers.
 */
export const AGENT_PRESETS: Readonly<Record<string, Preset>> = {
  "command-code": {
    command: "cmd",
    args: ["acp"],
    model: "deepseek/deepseek-v4.1-flash",
    modelSelect: "session-config",
    provider: "deepseek",
    supportsLoadSession: true,
    pricing: { inputPerMTok: 0.3, outputPerMTok: 1.2, cachedPerMTok: 0.006 },
  },
  // Vercel's fx on AI Gateway, where DeepSeek V4.1 Flash is a Token Pass featured model. `--provider gateway`
  // keeps it off any Google, Codex or Grok login. `ask` mode sends permission requests to penny-cua's policy
  // instead of fx's auto-mode review model, which would add a model call to every MCP tool call. fx's 64 KiB
  // default for always-loaded MCP schemas is too small for penny-cua's tools, so some (finish_task) had to be
  // searched for first.
  fx: {
    command: "fx",
    args: ["--context-limit", "mcp_selected_schema_bytes=262144", "acp", "--provider", "gateway", "--permission-mode", "ask"],
    model: "deepseek/deepseek-v4.1-flash",
    modelSelect: "session-config",
    supportsLoadSession: true,
    // Token Pass list price: DeepSeek's off-peak rate, flat around the clock (no peak doubling).
    pricing: { inputPerMTok: 0.15, outputPerMTok: 0.6, cachedPerMTok: 0.003 },
  },
  opencode: {
    command: "opencode",
    args: ["acp"],
  },
  codex: {
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
  },
  "claude-code": {
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
  },
};

export type ResolvedAgent = AgentConfig & { name: string };

/** Preset names in preset order, then agents defined only in config. */
export function agentNames(config: Config): string[] {
  return [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])];
}

/** Merge `config.agents[name]` over the matching preset and fill schema defaults. */
export function resolveAgentConfig(config: Config, name: string = config.defaultAgent): ResolvedAgent {
  const preset = AGENT_PRESETS[name] ?? {};
  const user = config.agents[name] ?? {};
  const merged = { ...preset, ...user, env: { ...preset.env, ...user.env } };
  if (!merged.command) {
    const known = agentNames(config).join(", ");
    throw new InvalidInputError(`unknown agent "${name}" (known: ${known})`);
  }
  return { ...agentConfig.parse(merged), name };
}
