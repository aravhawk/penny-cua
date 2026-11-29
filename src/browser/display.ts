import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir, platform } from "node:os";
import { isAbsolute, join } from "node:path";

type Env = Record<string, string | undefined>;

export interface BrowserMode {
  headless: boolean;
  /** One line for logs: why this mode was chosen. */
  reason: string;
  /** Display variables the browser and desktop tools need when a session was found. */
  env: Record<string, string>;
  /** Display server of the session used for headed mode. */
  session?: "wayland" | "x11" | "macos";
  /** True when a window was requested but no session exists, so the task runs headless instead of failing. */
  fellBack?: boolean;
}

export interface DisplayProbe {
  env?: Env;
  platform?: NodeJS.Platform;
  uid?: number;
  home?: string;
  x11Dir?: string;
  /** Resolves true when something accepts connections on the Unix socket. */
  canConnect?: (socketPath: string) => Promise<boolean>;
  /** True when the macOS GUI (Aqua) session is reachable. */
  hasAqua?: () => boolean;
}

const WAYLAND_ARGS = ["--ozone-platform-hint=auto"];

/** Extra Chromium flags a headed session needs. */
export function displayArgs(mode: BrowserMode): string[] {
  return mode.session === "wayland" ? WAYLAND_ARGS : [];
}

function socketConnects(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function ownedByUs(path: string, uid: number | undefined): boolean {
  try {
    return uid === undefined || statSync(path).uid === uid;
  } catch {
    return false;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function xauthority(env: Env, runtimeDir: string, home: string): string | undefined {
  const candidates = [env["XAUTHORITY"], join(home, ".Xauthority"), join(runtimeDir, "gdm", "Xauthority")];
  for (const name of listDir(runtimeDir)) if (name.startsWith(".mutter-Xwaylandauth.")) candidates.push(join(runtimeDir, name));
  return candidates.find((file): file is string => Boolean(file) && existsSync(file as string));
}

async function findLinuxSession(probe: Required<Pick<DisplayProbe, "env" | "x11Dir" | "canConnect">> & { uid: number | undefined; home: string }): Promise<BrowserMode | undefined> {
  const { env, x11Dir, canConnect, uid, home } = probe;
  const runtimeDir = env["XDG_RUNTIME_DIR"] || (uid === undefined ? "" : `/run/user/${uid}`);

  const waylandName = env["WAYLAND_DISPLAY"];
  if (waylandName) {
    const socket = isAbsolute(waylandName) ? waylandName : join(runtimeDir, waylandName);
    if (await canConnect(socket)) {
      return { headless: false, session: "wayland", env: { WAYLAND_DISPLAY: waylandName, ...(runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {}) }, reason: `Wayland session ${waylandName}` };
    }
  }
  const display = env["DISPLAY"];
  const local = display?.match(/^:(\d+)(?:\.\d+)?$/);
  if (display && local && (await canConnect(join(x11Dir, `X${local[1]}`)))) {
    return { headless: false, session: "x11", env: { DISPLAY: display, ...(env["XAUTHORITY"] ? { XAUTHORITY: env["XAUTHORITY"] } : {}) }, reason: `X11 display ${display}` };
  }

  if (!runtimeDir || !ownedByUs(runtimeDir, uid)) return undefined;
  for (const name of listDir(runtimeDir).filter((n) => /^wayland-\d+$/.test(n))) {
    const socket = join(runtimeDir, name);
    if (ownedByUs(socket, uid) && (await canConnect(socket))) {
      return { headless: false, session: "wayland", env: { WAYLAND_DISPLAY: name, XDG_RUNTIME_DIR: runtimeDir }, reason: `Wayland session ${name} found for this user` };
    }
  }
  for (const name of listDir(x11Dir).filter((n) => /^X\d+$/.test(n))) {
    const socket = join(x11Dir, name);
    if (!ownedByUs(socket, uid) || !(await canConnect(socket))) continue;
    const auth = xauthority(env, runtimeDir, home);
    return { headless: false, session: "x11", env: { DISPLAY: `:${name.slice(1)}`, ...(auth ? { XAUTHORITY: auth } : {}) }, reason: `X11 display :${name.slice(1)} found for this user` };
  }
  return undefined;
}

function aquaSession(): boolean {
  const res = spawnSync("launchctl", ["managername"], { encoding: "utf8", timeout: 3000 });
  return res.status === 0 && res.stdout.trim() === "Aqua";
}

/**
 * Pick headed or headless for a task. `setting` is the per-task flag or `browser.headless`:
 * `true`/`false` force a mode, `"auto"` uses a window only when this user has a live graphical session
 * (the current environment first, then the user's own Wayland/X11 sockets, so an SSH or service
 * process finds the desktop session) and otherwise runs headless. It never picks headed without a session.
 */
export async function resolveBrowserMode(setting: boolean | "auto", probe: DisplayProbe = {}): Promise<BrowserMode> {
  if (setting === true) return { headless: true, env: {}, reason: "headless (forced by configuration or flag)" };
  const plat = probe.platform ?? platform();
  const env = probe.env ?? process.env;
  const uid = probe.uid ?? process.getuid?.();
  const none = (why: string): BrowserMode =>
    setting === false
      ? { headless: true, env: {}, fellBack: true, reason: `headless (a window was requested but ${why})` }
      : { headless: true, env: {}, reason: `headless (${why})` };

  if (plat === "darwin") {
    return (probe.hasAqua ?? aquaSession)() ? { headless: false, session: "macos", env: {}, reason: "macOS desktop session" } : none("no macOS GUI session is reachable");
  }
  if (plat !== "linux") return none(`${plat} has no supported display handling`);
  const found = await findLinuxSession({ env, x11Dir: probe.x11Dir ?? "/tmp/.X11-unix", canConnect: probe.canConnect ?? socketConnects, uid, home: probe.home ?? homedir() });
  if (!found) return none("no graphical session found for this user");
  return { ...found, reason: `headed (${found.reason})` };
}
