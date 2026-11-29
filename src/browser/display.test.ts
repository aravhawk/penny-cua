import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { displayArgs, resolveBrowserMode } from "./display.js";

let root: string;
let runtime: string;
let x11: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penny-display-"));
  runtime = join(root, "run");
  x11 = join(root, "x11");
  mkdirSync(runtime);
  mkdirSync(x11);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const live = (...sockets: string[]) => async (path: string) => sockets.includes(path);
const linux = (extra: Parameters<typeof resolveBrowserMode>[1] = {}) => ({ platform: "linux" as const, x11Dir: x11, home: root, uid: undefined, ...extra });

describe("resolveBrowserMode", () => {
  it("honours an explicit headless request without probing", async () => {
    const mode = await resolveBrowserMode(true, linux({ canConnect: async () => { throw new Error("must not probe"); } }));
    expect(mode).toMatchObject({ headless: true, env: {} });
  });

  it("is headless when no session exists, and says why", async () => {
    const mode = await resolveBrowserMode("auto", linux({ env: {}, canConnect: live() }));
    expect(mode.headless).toBe(true);
    expect(mode.reason).toContain("no graphical session");
    expect(mode.fellBack).toBeUndefined();
  });

  it("marks a requested window that cannot be had as a fallback", async () => {
    const mode = await resolveBrowserMode(false, linux({ env: {}, canConnect: live() }));
    expect(mode).toMatchObject({ headless: true, fellBack: true });
  });

  it("uses the Wayland session from the environment when its socket answers", async () => {
    const socket = join(runtime, "wayland-0");
    const mode = await resolveBrowserMode("auto", linux({ env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: runtime }, canConnect: live(socket) }));
    expect(mode).toMatchObject({ headless: false, session: "wayland", env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: runtime } });
    expect(displayArgs(mode)).toEqual(["--ozone-platform-hint=auto"]);
  });

  it("ignores a stale DISPLAY whose socket is gone", async () => {
    const mode = await resolveBrowserMode("auto", linux({ env: { DISPLAY: ":9" }, canConnect: live() }));
    expect(mode.headless).toBe(true);
  });

  it("uses a live X11 display from the environment", async () => {
    const mode = await resolveBrowserMode("auto", linux({ env: { DISPLAY: ":1.0" }, canConnect: live(join(x11, "X1")) }));
    expect(mode).toMatchObject({ headless: false, session: "x11", env: { DISPLAY: ":1.0" } });
    expect(displayArgs(mode)).toEqual([]);
  });

  it("finds the desktop session of this user from an SSH shell with no display variables", async () => {
    writeFileSync(join(runtime, "wayland-0"), "");
    writeFileSync(join(runtime, "wayland-0.lock"), "");
    const mode = await resolveBrowserMode("auto", linux({ env: { XDG_RUNTIME_DIR: runtime }, canConnect: live(join(runtime, "wayland-0")) }));
    expect(mode).toMatchObject({ headless: false, session: "wayland", env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: runtime } });
    expect(mode.reason).toContain("found for this user");
  });

  it("falls back to this user's X11 socket and its Xauthority file", async () => {
    writeFileSync(join(x11, "X0"), "");
    writeFileSync(join(root, ".Xauthority"), "");
    const mode = await resolveBrowserMode("auto", linux({ env: { XDG_RUNTIME_DIR: runtime }, canConnect: live(join(x11, "X0")) }));
    expect(mode).toMatchObject({ headless: false, session: "x11", env: { DISPLAY: ":0", XAUTHORITY: join(root, ".Xauthority") } });
  });

  it("does not use sockets owned by another user", async () => {
    writeFileSync(join(x11, "X0"), "");
    const mode = await resolveBrowserMode("auto", linux({ env: { XDG_RUNTIME_DIR: runtime }, uid: (process.getuid?.() ?? 0) + 1, canConnect: live(join(x11, "X0")) }));
    expect(mode.headless).toBe(true);
  });

  it("uses the macOS GUI session only when one is reachable", async () => {
    expect(await resolveBrowserMode("auto", { platform: "darwin", hasAqua: () => true })).toMatchObject({ headless: false, session: "macos" });
    expect(await resolveBrowserMode("auto", { platform: "darwin", hasAqua: () => false })).toMatchObject({ headless: true });
  });

  it("runs headless on platforms without display handling", async () => {
    expect((await resolveBrowserMode("auto", { platform: "win32" })).headless).toBe(true);
  });
});
