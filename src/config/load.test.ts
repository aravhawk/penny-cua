import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig, loadConfigLenient, saveConfigText, saveConfigValue, setConfigAside } from "./load.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-config-"));
  file = join(dir, "config.json");
  delete process.env["PENNY_CUA_HEADLESS"];
});
afterEach(() => {
  delete process.env["PENNY_CUA_HEADLESS"];
  rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("keeps sibling settings when a flag overrides one field of a section", () => {
    writeFileSync(file, JSON.stringify({ browser: { executablePath: "/usr/bin/chromium", locale: "de-DE" } }));
    const { config } = loadConfig({ home: dir, file, overrides: { browser: { headless: true } } });
    expect(config.browser).toMatchObject({ headless: true, executablePath: "/usr/bin/chromium", locale: "de-DE" });
  });

  it("defaults the browser to automatic display handling", () => {
    expect(loadConfig({ home: dir, file }).config.browser.headless).toBe("auto");
  });

  it("reads PENNY_CUA_HEADLESS below explicit overrides", () => {
    process.env["PENNY_CUA_HEADLESS"] = "1";
    expect(loadConfig({ home: dir, file }).config.browser.headless).toBe(true);
    expect(loadConfig({ home: dir, file, overrides: { browser: { headless: false } } }).config.browser.headless).toBe(false);
    process.env["PENNY_CUA_HEADLESS"] = "bogus";
    expect(() => loadConfig({ home: dir, file })).toThrow(/PENNY_CUA_HEADLESS: must be 1, true, 0, false or auto/);
  });
});

describe("web addresses in the config", () => {
  it("accepts a bare host and stores it as https", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "cc.example.com/" }, integrations: {} }));
    expect(loadConfig({ home: dir, file }).config.server.publicUrl).toBe("https://cc.example.com");
  });

  it("still rejects something that cannot be an address, naming the key", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "not a url" } }));
    expect(() => loadConfig({ home: dir, file })).toThrow(/publicUrl/);
  });

  it("keeps only the origin of server.publicUrl, so the MCP endpoint never becomes /mcp/mcp", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "https://cc.example.com/mcp/" } }));
    expect(loadConfig({ home: dir, file }).config.server.publicUrl).toBe("https://cc.example.com");
  });

  it("keeps the query string of a webhook URL", () => {
    writeFileSync(file, JSON.stringify({ callbacks: { url: "hooks.example.com/notify?token=abc&channel=ops" } }));
    expect(loadConfig({ home: dir, file }).config.callbacks.url).toBe("https://hooks.example.com/notify?token=abc&channel=ops");
  });

  it("refuses credentials in a URL", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "https://user:pw@cc.example.com" } }));
    expect(() => loadConfig({ home: dir, file })).toThrow(/user name and password/);
  });

  it("reduces allowedHosts entries to host names", () => {
    writeFileSync(file, JSON.stringify({ server: { allowedHosts: ["https://cc.example.com/", " other.example.com "] } }));
    expect(loadConfig({ home: dir, file }).config.server.allowedHosts).toEqual(["cc.example.com", "other.example.com"]);
  });
});

describe("loadConfig errors", () => {
  it("names every problem in one ConfigError", () => {
    writeFileSync(file, JSON.stringify({ server: { port: "abc", publicUrl: "a b" } }));
    try {
      loadConfig({ home: dir, file });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).issues.map((i) => i.path.join("."))).toEqual(["server.port", "server.publicUrl"]);
    }
  });

  it("insists that a file named with --config exists, but not the default one", () => {
    expect(() => loadConfig({ home: dir, file, requireFile: true })).toThrow(/does not exist/);
    expect(loadConfig({ home: dir, file }).config.defaultAgent).toBeTruthy();
  });

  it("refuses a file whose top level is not an object", () => {
    writeFileSync(file, "[1]");
    expect(() => loadConfig({ home: dir, file })).toThrow(/top level must be a JSON object/);
  });
});

describe("loadConfigLenient", () => {
  it("drops only the section a missing required key belongs to and keeps every other setting", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode", server: { port: 9000 }, email: { imap: { host: 123, user: "me", password: "x" } } }));
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.issues?.map((i) => i.path.join("."))).toEqual(["email.imap.host"]);
    expect(loaded.config.defaultAgent).toBe("opencode");
    expect(loaded.config.server.port).toBe(9000);
    expect(loaded.config.email.imap).toBeUndefined();
  });

  it("reports a bad PENNY_CUA_HEADLESS as an environment problem and uses the default", () => {
    process.env["PENNY_CUA_HEADLESS"] = "maybe";
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.issues).toEqual([expect.objectContaining({ env: "PENNY_CUA_HEADLESS" })]);
    expect(loaded.config.browser.headless).toBe("auto");
  });

  it("returns the valid settings and names each invalid key instead of throwing", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode", server: { port: "abc", publicUrl: "not a url" } }));
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.config.defaultAgent).toBe("opencode");
    expect(loaded.config.server.port).toBe(8788);
    expect(loaded.config.server.publicUrl).toBeUndefined();
    expect(loaded.issues?.map((i) => i.path.join("."))).toEqual(["server.port", "server.publicUrl"]);
  });

  it("survives a file that is not JSON and says so", () => {
    writeFileSync(file, "{ nope");
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.issues).toHaveLength(1);
    expect(loaded.issues?.[0]?.path).toEqual([]);
    expect(loaded.config.defaultAgent).toBeTruthy();
  });

  it("reports no issues for a healthy or missing file", () => {
    expect(loadConfigLenient({ home: dir, file }).issues).toEqual([]);
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "cc.example.com" } }));
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.issues).toEqual([]);
    expect(loaded.config.server.publicUrl).toBe("https://cc.example.com");
  });
});

describe("saveConfigText", () => {
  const read = (): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

  it("stores numbers and booleans as JSON and everything else as text", () => {
    expect(saveConfigText(file, ["server", "port"], "9000")).toEqual([]);
    expect(saveConfigText(file, ["server", "trustProxy"], "true")).toEqual([]);
    expect(saveConfigText(file, ["defaultAgent"], "opencode")).toEqual([]);
    expect(read()).toEqual({ server: { port: 9000, trustProxy: true }, defaultAgent: "opencode" });
  });

  it("stores digits as text when the key wants text", () => {
    expect(saveConfigText(file, ["notifiers", "discord", "webhookUrl"], "12345")).toEqual([]);
    expect(read()).toEqual({ notifiers: { discord: { webhookUrl: "12345" } } });
  });

  it("refuses a value that fits neither way", () => {
    expect(saveConfigText(file, ["server", "port"], "99999")).not.toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("moves an unreadable file aside", () => {
    writeFileSync(file, "{ nope");
    setConfigAside(file);
    expect(existsSync(`${file}.bak`)).toBe(true);
    expect(loadConfigLenient({ home: dir, file }).issues).toEqual([]);
  });
});

describe("saveConfigValue", () => {
  const read = (): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

  it("writes a valid value, keeps the old file as .bak and leaves other keys alone", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode" }));
    expect(saveConfigValue(file, ["server", "publicUrl"], "https://cc.example.com")).toEqual([]);
    expect(read()).toEqual({ defaultAgent: "opencode", server: { publicUrl: "https://cc.example.com" } });
    expect(JSON.parse(readFileSync(`${file}.bak`, "utf8"))).toEqual({ defaultAgent: "opencode" });
  });

  it("refuses an invalid value and writes nothing", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode" }));
    const problems = saveConfigValue(file, ["server", "port"], "abc");
    expect(problems.map((p) => p.path.join("."))).toEqual(["server.port"]);
    expect(read()).toEqual({ defaultAgent: "opencode" });
    expect(existsSync(`${file}.bak`)).toBe(false);
  });

  it("creates the file when there is none", () => {
    expect(saveConfigValue(file, ["defaultAgent"], "opencode")).toEqual([]);
    expect(read()).toEqual({ defaultAgent: "opencode" });
  });

  it("saves a good value even while another key is already invalid, and can remove the bad one", () => {
    writeFileSync(file, JSON.stringify({ server: { port: "abc" } }));
    expect(saveConfigValue(file, ["defaultAgent"], "opencode")).toEqual([]);
    expect(read()).toEqual({ server: { port: "abc" }, defaultAgent: "opencode" });
    expect(saveConfigValue(file, ["server", "port"], undefined)).toEqual([]);
    expect(loadConfig({ home: dir, file }).config.server.port).toBe(8788);
  });

  it("still refuses a bad value for a key that is already invalid", () => {
    writeFileSync(file, JSON.stringify({ server: { port: "abc" } }));
    expect(saveConfigValue(file, ["server", "port"], "still-bad")).not.toEqual([]);
    expect(read()).toEqual({ server: { port: "abc" } });
  });
});

describe("repairing array settings", () => {
  it("replaces a single invalid flag and preserves its neighbours", () => {
    writeFileSync(file, JSON.stringify({ browser: { args: ["--first", 42, "--last"] } }));
    expect(saveConfigText(file, ["browser", "args", "1"], "--middle")).toEqual([]);
    expect(loadConfig({ file }).config.browser.args).toEqual(["--first", "--middle", "--last"]);
  });

  it("keeps valid flags when ignoring or removing multiple bad entries", () => {
    writeFileSync(file, JSON.stringify({ browser: { args: [1, "--first", 2, "--last"] } }));
    const { issues, config } = loadConfigLenient({ file });
    expect(config.browser.args).toEqual(["--first", "--last"]);
    expect(issues).toHaveLength(2);
    for (const issue of issues ?? []) expect(saveConfigValue(file, issue.path, undefined)).toEqual([]);
    expect(loadConfig({ file }).config.browser.args).toEqual(["--first", "--last"]);
  });

  it("repairs a field inside a scheduled task without replacing the schedule", () => {
    const good = { name: "one", cron: "0 1 * * *", task: { prompt: "check status" } };
    const bad = { ...good, name: "two", task: { prompt: 12 } };
    writeFileSync(file, JSON.stringify({ schedule: { cron: [bad, good] } }));
    const { issues, config } = loadConfigLenient({ file });
    expect(config.schedule.cron.map((entry) => entry.name)).toEqual(["one"]);
    expect(issues?.map((i) => i.path)).toEqual([["schedule", "cron", "0", "task", "prompt"]]);
    expect(saveConfigText(file, issues![0]!.path, "check again")).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ schedule: { cron: [{ ...bad, task: { prompt: "check again" } }, good] } });
  });

  it("ignores a broken job only once even when several fields are missing", () => {
    const good = { name: "one", cron: "0 1 * * *", task: { prompt: "check status" } };
    writeFileSync(file, JSON.stringify({ schedule: { cron: [{}, good] } }));
    const { issues, config } = loadConfigLenient({ file });
    expect(issues).toHaveLength(3);
    expect(config.schedule.cron).toMatchObject([good]);
  });

  it("can repair index 1 while index 10 is still invalid", () => {
    const args: unknown[] = Array(11).fill("--ok");
    args[1] = 1;
    args[10] = 10;
    writeFileSync(file, JSON.stringify({ browser: { args } }));
    expect(saveConfigText(file, ["browser", "args", "1"], "--fixed")).toEqual([]);
    args[1] = "--fixed";
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ browser: { args } });
  });
});
