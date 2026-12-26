import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import type { Config } from "../config/schema.js";

export interface ResolvedBinary {
  command: string;
  /** Leading args (e.g. the script path when launched through node). */
  args: string[];
  source: "path" | "bundled" | "config";
}

function onPath(name: string): string | undefined {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** agent-browser: PATH first (a global install the user manages), else the copy bundled as a dependency. */
export function resolveAgentBrowser(): ResolvedBinary | undefined {
  const found = onPath("agent-browser");
  if (found) return { command: found, args: [], source: "path" };
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("agent-browser/package.json");
    const pkg = require(pkgPath) as { bin?: string | Record<string, string> };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["agent-browser"];
    if (!rel) return undefined;
    return { command: process.execPath, args: [join(dirname(pkgPath), rel)], source: "bundled" };
  } catch {
    return undefined;
  }
}

export function resolveAgentDesktop(config: Config): ResolvedBinary | undefined {
  const name = config.desktop.command;
  const found = name.includes("/") ? (existsSync(name) ? name : undefined) : onPath(name);
  if (found) return { command: found, args: [], source: found === name ? "config" : "path" };
  if (name !== "agent-desktop") return undefined;
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("agent-desktop/package.json");
    const pkg = require(pkgPath) as { bin?: string | Record<string, string> };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["agent-desktop"];
    if (!rel) return undefined;
    return { command: join(dirname(pkgPath), rel), args: [], source: "bundled" };
  } catch {
    return undefined;
  }
}

const CHROME_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

/** Find a Chromium-family browser. Raspberry Pi OS ships `chromium`; Google offers no arm64 Linux Chrome. */
export function findChrome(config: Config): string | undefined {
  const explicit = config.browser.executablePath ?? process.env["AGENT_BROWSER_EXECUTABLE_PATH"];
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate.startsWith("/")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const found = onPath(candidate);
    if (found) return found;
  }
  return undefined;
}

export function chromeVersion(executable: string): string | undefined {
  const res = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 8000 });
  if (res.status !== 0) return undefined;
  return res.stdout.trim() || undefined;
}
