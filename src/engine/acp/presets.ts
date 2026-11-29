import { agentConfig, type AgentConfig, type Config } from "../../config/schema.js";
import { InvalidInputError } from "../../util/errors.js";

type Preset = Partial<AgentConfig>;

/**
 * Built-in launch recipes for common ACP agents. User config under `agents.<name>` is merged
 * over these (scalars replace, `env` is merged key by key), so a preset can be tweaked or a
 * brand-new agent defined with just `command`.
 *
 * Verified Nov 2026: `cmd acp` (command-code 1.93), `gemini --acp` (gemini-cli 0.71; the older
 * `--experimental-acp` still works but is deprecated), `@agentclientprotocol/claude-agent-acp` and
 * `@agentclientprotocol/codex-acp` (the `@zed-industries/*` packages are deprecated aliases).
 * `opencode acp` is taken from the opencode docs and was not exercised here.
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
  opencode: {
    command: "opencode",
    args: ["acp"],
  },
  "gemini-cli": {
    command: "gemini",
    args: ["--acp"],
    modelSelect: "arg:--model",
  },
  "claude-code": {
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
  },
  codex: {
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
  },
};

export type ResolvedAgent = AgentConfig & { name: string };

/** Merge `config.agents[name]` over the matching preset and fill schema defaults. */
export function resolveAgentConfig(config: Config, name: string = config.defaultAgent): ResolvedAgent {
  const preset = AGENT_PRESETS[name] ?? {};
  const user = config.agents[name] ?? {};
  const merged = { ...preset, ...user, env: { ...preset.env, ...user.env } };
  if (!merged.command) {
    const known = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])].sort().join(", ");
    throw new InvalidInputError(`unknown agent "${name}" (known: ${known})`);
  }
  return { ...agentConfig.parse(merged), name };
}
