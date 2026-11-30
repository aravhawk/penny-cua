import type { Command } from "commander";
import { formatDoctor, runDoctor } from "../../doctor/checks.js";
import { resolveAgentConfig } from "../../engine/index.js";
import { buildAgentEnv } from "../../engine/acp/env.js";
import { problemLabel, type ConfigProblem, type LoadedConfig } from "../../config/load.js";
import type { CheckResult } from "../../doctor/checks.js";
import { serviceStatus } from "../../service/manager.js";
import { serviceContext } from "./service.js";

export function register(program: Command, load: () => LoadedConfig, problems: ConfigProblem[] = []): void {
  program
    .command("doctor")
    .description("Check dependencies, architecture, display/Wayland capabilities and agent authentication")
    .option("--probe", "also start the ACP agent and verify it can open a session (needs network and a logged-in agent)")
    .option("--json", "machine-readable output")
    .action(async (o: { probe?: boolean; json?: boolean }) => {
      const loaded = load();
      const { config, paths, file } = loaded;
      const broken: CheckResult[] = problems.map((p, i) => ({
        id: `config-${i}`,
        title: "Configuration",
        status: "fail",
        detail: `${problemLabel(p)}: ${p.message}`,
        fix: p.source === "env" ? "Correct or unset the environment variable." : `penny-cua setup shows each bad key and offers to fix it, or edit ${file ?? paths.config}`,
      }));
      const results = broken.concat(await runDoctor({ config, paths, configFile: file, probeAgent: o.probe, serviceStatus: () => serviceStatus(serviceContext(loaded)) }, (name) => {
        const agent = resolveAgentConfig(config, name);
        return { command: agent.command, args: agent.args, env: buildAgentEnv(agent.env) };
      }));
      console.log(o.json ? JSON.stringify(results, null, 2) : formatDoctor(results));
      if (results.some((r) => r.status === "fail")) process.exitCode = 1;
    });
}
