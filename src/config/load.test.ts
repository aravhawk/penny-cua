import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, loadConfigLenient, saveConfigValue } from "./load.js";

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
    expect(loadConfig({ home: dir, file }).config.browser.headless).toBe("auto");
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

  it("reduces allowedHosts entries to host names", () => {
    writeFileSync(file, JSON.stringify({ server: { allowedHosts: ["https://cc.example.com/", " other.example.com "] } }));
    expect(loadConfig({ home: dir, file }).config.server.allowedHosts).toEqual(["cc.example.com", "other.example.com"]);
  });
});

describe("loadConfigLenient", () => {
  it("returns the valid settings and names each invalid key instead of throwing", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode", server: { port: "abc", publicUrl: "not a url" } }));
    const loaded = loadConfigLenient({ home: dir, file });
    expect(loaded.config.defaultAgent).toBe("opencode");
    expect(loaded.config.server.port).toBe(8787);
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
    expect(loadConfig({ home: dir, file }).config.server.port).toBe(8787);
  });

  it("still refuses a bad value for a key that is already invalid", () => {
    writeFileSync(file, JSON.stringify({ server: { port: "abc" } }));
    expect(saveConfigValue(file, ["server", "port"], "still-bad")).not.toEqual([]);
    expect(read()).toEqual({ server: { port: "abc" } });
  });
});
