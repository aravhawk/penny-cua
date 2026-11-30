import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installService, loadServiceEnv, logsCommand, restartService, serviceStatus, uninstallService, type Exec, type ServiceContext } from "./manager.js";
import { launchdPlist, systemdUnit, type UnitSpec } from "./unit.js";

const spec: UnitSpec = {
  node: "/usr/bin/node",
  cli: "/opt/penny cua/dist/cli/main.js",
  serveArgs: ["--headless"],
  path: "/home/pi/.nvm/bin:/usr/bin",
  home: "/home/pi",
  env: { PENNY_CUA_HOME: "/data/penny" },
  logFile: "/home/pi/.penny-cua/logs/service.log",
};

describe("loadServiceEnv", () => {
  it("reads <home>/service.env without overriding variables that are already set, and flags a readable file", () => {
    const home = mkdtempSync(join(tmpdir(), "penny-env-"));
    try {
      writeFileSync(join(home, "service.env"), "PENNY_CUA_VAULT_PASSPHRASE=correct horse\nKEEP=from-file\n");
      chmodSync(join(home, "service.env"), 0o644);
      const env: NodeJS.ProcessEnv = { KEEP: "from-env" };
      const result = loadServiceEnv(home, env);
      expect(env).toEqual({ KEEP: "from-env", PENNY_CUA_VAULT_PASSPHRASE: "correct horse" });
      expect(result.loaded).toEqual(["PENNY_CUA_VAULT_PASSPHRASE"]);
      expect(result.warning).toContain("chmod 600");
      chmodSync(join(home, "service.env"), 0o600);
      expect(loadServiceEnv(home, {}).warning).toBeUndefined();
      expect(loadServiceEnv(join(home, "missing"), {})).toEqual({ loaded: [] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("unit files", () => {
  it("writes a systemd user unit that restarts on failure and starts at boot", () => {
    const unit = systemdUnit(spec);
    expect(unit).toContain('ExecStart=/usr/bin/node "/opt/penny cua/dist/cli/main.js" serve --headless');
    expect(unit).toContain("Environment=PATH=/home/pi/.nvm/bin:/usr/bin");
    expect(unit).toContain("Environment=PENNY_CUA_HOME=/data/penny");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("EnvironmentFile");
  });

  it("escapes systemd specifiers in paths", () => {
    expect(systemdUnit({ ...spec, cli: "/opt/100%/main.js" })).toContain('"/opt/100%%/main.js"');
  });

  it("writes a launchd agent that restarts after non-zero exits", () => {
    const plist = launchdPlist({ ...spec, cli: "/opt/a&b/main.js" });
    expect(plist).toContain("<string>/opt/a&amp;b/main.js</string>");
    expect(plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>PENNY_CUA_HOME</key><string>/data/penny</string>");
    expect(plist).toContain("<string>serve</string>");
  });
});

let home: string;
let calls: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-service-"));
  calls = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function context(platform: NodeJS.Platform, reply: (call: string) => { code?: number; stdout?: string; stderr?: string } = () => ({})): ServiceContext {
  const exec: Exec = async (command, args) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    const r = reply(call);
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return {
    platform,
    home,
    uid: 501,
    user: "pi",
    exec,
    node: "/usr/bin/node",
    cli: "/opt/penny/dist/cli/main.js",
    path: "/usr/bin",
    stateDir: join(home, ".penny-cua"),
    env: {},
    server: { host: "127.0.0.1", port: 8787 },
    fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
  };
}

const unitFile = (): string => join(home, ".config", "systemd", "user", "penny-cua.service");

describe("linux service", () => {
  const active = (call: string) => {
    if (call.includes("show penny-cua")) return { stdout: "ActiveState=active\nSubState=running\nMainPID=4242\nUnitFileState=enabled\nNRestarts=0\n" };
    if (call.includes("show-user")) return { stdout: "yes\n" };
    return {};
  };

  it("writes the unit, enables it, (re)starts it so a changed unit or config applies, and reports healthy", async () => {
    const result = await installService(context("linux", active));
    expect(result.running).toBe(true);
    expect(readFileSync(unitFile(), "utf8")).toContain("serve --headless");
    expect(calls).toContain("systemctl --user daemon-reload");
    expect(calls).toContain("systemctl --user enable penny-cua");
    expect(calls.indexOf("systemctl --user restart penny-cua")).toBeGreaterThan(calls.indexOf("systemctl --user enable penny-cua"));
    expect(calls.some((c) => c.startsWith("loginctl enable-linger"))).toBe(false);
  });

  it("uses --headed on request", async () => {
    await installService(context("linux", active), { headed: true });
    expect(readFileSync(unitFile(), "utf8")).toContain("serve --headed");
  });

  it("enables lingering when it is off, and says what to run when that is refused", async () => {
    const enabled = await installService(context("linux", (c) => (c.includes("show-user") ? { stdout: "no\n" } : active(c))));
    expect(calls).toContain("loginctl enable-linger pi");
    expect(enabled.notes[0]).toContain("starts at boot");

    const refused = await installService(context("linux", (c) => (c.includes("show-user") ? { stdout: "no\n" } : c.startsWith("loginctl enable-linger") ? { code: 1, stderr: "denied" } : active(c))));
    expect(refused.notes[0]).toContain("sudo loginctl enable-linger pi");
  });

  it("explains a missing user systemd instance", async () => {
    await expect(installService(context("linux", () => ({ code: 1, stderr: "Failed to connect to bus" })))).rejects.toThrow(/Failed to connect to bus/);
  });

  it("reports status, restarts and removes the unit", async () => {
    const ctx = context("linux", active);
    await installService(ctx);
    expect(await serviceStatus(ctx)).toMatchObject({ installed: true, running: true, enabled: true, healthy: true, pid: 4242, linger: true });
    await restartService(ctx);
    expect(calls).toContain("systemctl --user restart penny-cua");
    expect(await uninstallService(ctx)).toEqual({ removed: true });
    expect(existsSync(unitFile())).toBe(false);
    expect((await serviceStatus(ctx)).detail).toContain("not installed");
  });

  it("shows how to read the log", () => {
    expect(logsCommand(context("linux"), { follow: true, lines: 20 })).toEqual({ command: "journalctl", args: ["--user", "-u", "penny-cua", "-n", "20", "--no-pager", "-f"] });
  });
});

describe("macOS service", () => {
  const agent = join("Library", "LaunchAgents", "ai.penny-cua.plist");

  it("bootstraps the launchd agent and reads its state", async () => {
    const ctx = context("darwin", (c) => (c.startsWith("launchctl print") ? { stdout: "state = running\n\tpid = 99\n" } : {}));
    const result = await installService(ctx);
    expect(result.running).toBe(true);
    expect(existsSync(join(home, agent))).toBe(true);
    expect(calls).toContain(`launchctl bootstrap gui/501 ${join(home, agent)}`);
    expect(await serviceStatus(ctx)).toMatchObject({ running: true, pid: 99, healthy: true });
    await restartService(ctx);
    expect(calls).toContain("launchctl kickstart -k gui/501/ai.penny-cua");
    expect(logsCommand(ctx, { lines: 5 }).command).toBe("tail");
  });

  it("is unsupported elsewhere", async () => {
    await expect(installService(context("win32"))).rejects.toThrow(/not supported/);
  });
});
