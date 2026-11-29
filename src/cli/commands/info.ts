import type { Command } from "commander";
import { AGENT_PRESETS, describeWindow, isPeak, nextOffPeak, resolveAgentConfig } from "../../engine/index.js";
import type { LoadedConfig } from "../../config/load.js";

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("agents")
    .description("List the ACP agents penny-cua can drive (built-in presets plus your config)")
    .action(() => {
      const { config } = load();
      const names = [...new Set([...Object.keys(AGENT_PRESETS), ...Object.keys(config.agents)])].sort();
      for (const name of names) {
        const a = resolveAgentConfig(config, name);
        const marker = name === config.defaultAgent ? "*" : " ";
        console.log(`${marker} ${name.padEnd(14)} ${a.command} ${a.args.join(" ")}${a.model ? `  (model: ${a.model})` : ""}`);
      }
    });

  program
    .command("offpeak")
    .description("Show whether DeepSeek peak pricing is in effect and when the next off-peak window starts")
    .action(() => {
      const { config } = load();
      const cfg = config.schedule.offPeak;
      const now = new Date();
      const peak = isPeak(now, cfg);
      console.log(describeWindow(cfg));
      console.log(peak ? `Now: PEAK. Next off-peak starts ${nextOffPeak(now, cfg).toISOString()}` : "Now: off-peak.");
    });
}
