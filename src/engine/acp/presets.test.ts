import { describe, expect, it } from "vitest";
import { configSchema } from "../../config/schema.js";
import { AGENT_PRESETS, resolveAgentConfig } from "./presets.js";

describe("resolveAgentConfig", () => {
  it("returns the command-code preset by default", () => {
    const agent = resolveAgentConfig(configSchema.parse({}));
    expect(agent).toMatchObject({ name: "command-code", command: "cmd", args: ["acp"], provider: "deepseek", permissions: "allow-computer-use" });
    expect(agent.model).toContain("deepseek");
  });

  it("merges user config over presets and merges env key by key", () => {
    const config = configSchema.parse({ agents: { opencode: { model: "x/y", env: { A: "1" } }, "command-code": { env: { B: "2" } } } });
    expect(resolveAgentConfig(config, "opencode")).toMatchObject({ command: "opencode", args: ["acp"], model: "x/y", env: { A: "1" } });
    expect(resolveAgentConfig(config, "command-code").env).toEqual({ B: "2" });
  });

  it("supports brand-new agents defined by command alone", () => {
    const config = configSchema.parse({ agents: { mine: { command: "my-agent", args: ["--acp"] } } });
    expect(resolveAgentConfig(config, "mine")).toMatchObject({ name: "mine", command: "my-agent", modelSelect: "session-config" });
  });

  it("rejects unknown agents and lists the known ones", () => {
    expect(() => resolveAgentConfig(configSchema.parse({}), "nope")).toThrow(/unknown agent "nope".*command-code/);
  });

  it("ships every documented preset", () => {
    expect(Object.keys(AGENT_PRESETS)).toEqual(["command-code", "fx", "opencode", "codex", "claude-code"]);
    expect(AGENT_PRESETS["fx"]).toMatchObject({ command: "fx", args: ["--context-limit", "mcp_selected_schema_bytes=262144", "acp", "--provider", "gateway", "--permission-mode", "ask"], model: "deepseek/deepseek-v4.1-flash" });
    expect(AGENT_PRESETS["claude-code"]?.args).toContain("@agentclientprotocol/claude-agent-acp");
    expect(AGENT_PRESETS["codex"]?.args).toContain("@agentclientprotocol/codex-acp");
  });
});
