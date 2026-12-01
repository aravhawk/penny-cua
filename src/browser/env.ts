import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import { detectDesktop, desktopMcpServer } from "../desktop/detect.js";
import type { BrowserFactory } from "../engine/deps.js";
import type { McpServerSpec } from "../types.js";
import { PennyError } from "../util/errors.js";
import { selfCommand } from "../util/self.js";
import { taskNeedsVision } from "../vision/triggers.js";
import { resolveAgentBrowser } from "./binary.js";
import { AgentBrowserDriver } from "./driver.js";
import { resolveBrowserMode } from "./display.js";
import { allowedDomainsToEnv } from "./domains.js";
import { planLaunch, writeLaunchConfig } from "./launch.js";

const PASS_ENV = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY"];

/**
 * Builds the per-task browser: a persistent-profile Chromium session owned by agent-browser,
 * exposed to the ACP agent through a redacting MCP proxy, plus a direct driver for the daemon.
 */
export function createBrowserFactory(config: Config, paths: Paths): BrowserFactory {
  return async (ctx) => {
    const binary = resolveAgentBrowser();
    if (!binary) throw new PennyError("agent-browser not found: install it (npm i -g agent-browser) or reinstall penny-cua", "browser_unavailable", 503, "Run penny-cua doctor; reinstalling penny-cua restores the bundled agent-browser.");
    const session = (ctx.session ?? `pc-${ctx.taskId}`).replace(/[^a-zA-Z0-9_-]/g, "");
    const setting = ctx.spec.headless ?? config.browser.headless;
    const mode = await resolveBrowserMode(setting, config.browser.display ? { env: { ...process.env, DISPLAY: config.browser.display } } : {});
    ctx.log(mode.fellBack ? "warn" : "info", `browser: ${mode.reason}`);
    const plan = planLaunch(config, ctx.spec, { profilesDir: paths.profilesDir, session, mode });
    const runDir = join(paths.runDir, ctx.taskId);
    const configFile = writeLaunchConfig(plan, runDir);

    const env: Record<string, string> = {};
    for (const key of PASS_ENV) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    Object.assign(env, plan.env);
    const driver = new AgentBrowserDriver({ binary, configFile, env });

    const self = selfCommand(["browser-mcp"]);
    const browserServer: McpServerSpec = {
      name: "browser",
      command: self.command,
      args: self.args,
      env: {
        ...env,
        PENNY_BROWSER_CONFIG: configFile,
        PENNY_BROWSER_HUMANIZE: config.browser.humanize ? "1" : "",
        PENNY_BROWSER_TOOLS: config.browser.tools,
        PENNY_BROWSER_MAX_CHARS: String(config.browser.maxOutputChars),
        PENNY_VISION: config.vision.enabled && config.vision.maxCalls > 0 ? "1" : "",
        PENNY_VISION_LOW_PX: String(config.vision.lowPx),
        PENNY_TASK_VISUAL: taskNeedsVision(ctx.spec.prompt) ? "1" : "",
        PENNY_TOOLS_ENDPOINT: ctx.rpc.endpoint,
        PENNY_TOOLS_TOKEN: ctx.rpc.token,
        PENNY_ALLOWED_DOMAINS: allowedDomainsToEnv(ctx.spec.allowedDomains),
      },
    };
    const desktopEnv = { ...process.env, ...mode.env };
    const desktop = detectDesktop(config, { env: desktopEnv });
    const desktopServer = ctx.spec.desktop === false ? undefined : desktopMcpServer(config, desktop, desktopEnv);

    return {
      driver,
      mcpServers: desktopServer ? [browserServer, desktopServer] : [browserServer],
      desktop,
      headless: plan.headless,
      async cleanup() {
        await driver.close();
        rmSync(runDir, { recursive: true, force: true });
      },
      async detach() {
        rmSync(runDir, { recursive: true, force: true });
      },
    };
  };
}
