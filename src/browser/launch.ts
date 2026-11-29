import { chmodSync, mkdirSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import type { Config } from "../config/schema.js";
import type { TaskSpec } from "../types.js";
import { writeJsonFile } from "../util/fs.js";
import { chromeVersion, findChrome } from "./binary.js";
import { displayArgs, type BrowserMode } from "./display.js";

const STEALTH_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--no-first-run",
  "--no-default-browser-check",
  "--password-store=basic",
  "--disable-features=Translate,MediaRouter",
];

function platformToken(): string {
  switch (platform()) {
    case "darwin":
      return "Macintosh; Intel Mac OS X 10_15_7";
    case "win32":
      return "Windows NT 10.0; Win64; x64";
    default:
      return arch() === "arm64" ? "X11; Linux aarch64" : "X11; Linux x86_64";
  }
}

/**
 * A believable user agent. Headless Chromium advertises itself as "HeadlessChrome", which many bot
 * checks reject outright, so we build a normal desktop Chrome UA from the installed browser version.
 */
function buildUserAgent(executable: string | undefined, override?: string): string | undefined {
  if (override) return override;
  const version = executable ? chromeVersion(executable)?.match(/(\d+)\.\d+\.\d+\.\d+/) : undefined;
  if (!version) return undefined;
  return `Mozilla/5.0 (${platformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version[1]}.0.0.0 Safari/537.36`;
}

export interface LaunchPlan {
  /** Contents of the trusted agent-browser config file. */
  config: Record<string, unknown>;
  /** Extra environment for every agent-browser process of this task. */
  env: Record<string, string>;
  executablePath?: string;
  headless: boolean;
  profileDir: string;
}

export function sanitizeProfileName(name: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return clean || "default";
}

export function planLaunch(config: Config, spec: TaskSpec, opts: { profilesDir: string; session: string; mode: BrowserMode }): LaunchPlan {
  const b = config.browser;
  const { mode } = opts;
  const headless = mode.headless;
  const executablePath = findChrome(config);
  const profileDir = join(opts.profilesDir, sanitizeProfileName(spec.profile ?? "default"));
  const args = [...(b.stealth ? STEALTH_ARGS : []), `--lang=${b.locale}`, `--window-size=${b.viewport.width},${b.viewport.height}`, ...displayArgs(mode), ...b.args];
  const userAgent = b.stealth || b.userAgent ? buildUserAgent(executablePath, b.userAgent) : undefined;
  const cfg: Record<string, unknown> = {
    headed: !headless,
    profile: profileDir,
    args: args.join(","),
    idleTimeout: "30m",
  };
  if (executablePath) cfg["executablePath"] = executablePath;
  if (userAgent) cfg["userAgent"] = userAgent;
  if (b.proxy) cfg["proxy"] = b.proxy;
  const domains = spec.allowedDomains?.length ? spec.allowedDomains.join(",") : undefined;
  const env: Record<string, string> = { ...mode.env, AGENT_BROWSER_SESSION: opts.session, AGENT_BROWSER_NO_VERSION_CHECK: "1" };
  if (domains) env["AGENT_BROWSER_ALLOWED_DOMAINS"] = domains;
  if (b.display && !headless) env["DISPLAY"] = b.display;
  return { config: cfg, env, executablePath, headless, profileDir };
}

/** Write the trusted agent-browser config for a task (0600) and return its path. */
export function writeLaunchConfig(plan: LaunchPlan, dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(plan.profileDir, { recursive: true, mode: 0o700 });
  chmodSync(plan.profileDir, 0o700);
  const file = join(dir, "agent-browser.json");
  writeJsonFile(file, plan.config);
  return file;
}
