import { spawnSync } from "node:child_process";
import { platform } from "node:os";
import type { Config } from "../config/schema.js";
import type { DesktopCapabilities, McpServerSpec } from "../types.js";
import { resolveAgentDesktop } from "../browser/binary.js";

type Env = Record<string, string | undefined>;

export function sessionType(env: Env = process.env, plat: NodeJS.Platform = platform()): DesktopCapabilities["session"] {
  if (plat === "darwin") return "macos";
  if (env["XDG_SESSION_TYPE"] === "wayland" || env["WAYLAND_DISPLAY"]) return "wayland";
  if (env["DISPLAY"]) return "x11";
  return "none";
}

/**
 * What desktop automation can do here. agent-desktop reads the accessibility tree (AT-SPI on Linux,
 * AX on macOS), so semantic click/type works on Wayland; synthetic pointer and raw keyboard input
 * does not, because Wayland compositors (labwc on Raspberry Pi OS) do not allow it for ordinary clients.
 */
export function detectDesktop(config: Config, opts: { env?: Env; plat?: NodeJS.Platform; statusProbe?: () => { ok: boolean; text: string } } = {}): DesktopCapabilities {
  const env = opts.env ?? process.env;
  const plat = opts.plat ?? platform();
  const session = sessionType(env, plat);
  const notes: string[] = [];
  const caps: DesktopCapabilities = { available: false, platform: plat, session, pointerInput: false, semanticActions: false, notes };

  if (config.desktop.enabled === false) {
    notes.push("Desktop automation disabled in config (desktop.enabled=false).");
    return caps;
  }
  if (plat === "win32") {
    notes.push("Windows is not a supported penny-cua host.");
    return caps;
  }
  if (session === "none") {
    notes.push("No graphical session is reachable for this user, so desktop automation is off. Browser tasks run headless and are unaffected.");
    return caps;
  }
  const bin = resolveAgentDesktop(config);
  if (!bin) {
    notes.push("agent-desktop is not installed (npm i -g agent-desktop). Browser tasks are unaffected.");
    return caps;
  }
  const probe = opts.statusProbe ?? (() => {
    const res = spawnSync(bin.command, [...bin.args, "status"], { encoding: "utf8", timeout: 10_000, env: { ...process.env, ...env } as NodeJS.ProcessEnv });
    return { ok: res.status === 0, text: (res.stdout || res.stderr || "").slice(0, 2000) };
  });
  const status = probe();
  if (!status.ok) {
    notes.push(`agent-desktop status failed: ${status.text.split("\n")[0] ?? "unknown error"}`);
    return caps;
  }
  caps.available = true;
  caps.semanticActions = true;
  if (session === "wayland") {
    caps.pointerInput = false;
    notes.push("Wayland session: only semantic actions (click, type, set-value, select via the accessibility tree) are available. Coordinate clicks, mouse moves and raw key presses are not reliable; never rely on screen coordinates.");
  } else {
    caps.pointerInput = true;
    notes.push(session === "macos" ? "macOS: grant Accessibility permission to the terminal/service running penny-cua." : "X11 session: semantic actions and physical input (--headed) are available.");
  }
  if (plat === "linux") notes.push("Linux needs a running AT-SPI bus; some apps (Chromium/Electron) only expose their tree when accessibility is enabled.");
  return caps;
}

export function desktopMcpServer(config: Config, caps: DesktopCapabilities, sourceEnv: Env = process.env): McpServerSpec | undefined {
  if (!caps.available) return undefined;
  const bin = resolveAgentDesktop(config);
  if (!bin) return undefined;
  const args = [...bin.args, "mcp"];
  if (caps.session === "x11" || caps.session === "macos") args.push("--headed");
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = sourceEnv[key];
    if (value) env[key] = value;
  }
  return { name: "desktop", command: bin.command, args, env };
}
