import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkConfigValue, loadConfig, loadConfigLenient, problemLabel, setConfigAside, storeConfigValue } from "./load.js";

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
    expect(() => loadConfig({ home: dir, file })).toThrow(/PENNY_CUA_HEADLESS must be 1, true, 0, false or auto/);
  });
});

describe("server.publicUrl", () => {
  it("accepts a bare hostname and stores the normalised origin", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "pc.aravhawk.com/" } }));
    expect(loadConfig({ home: dir, file }).config.server.publicUrl).toBe("https://pc.aravhawk.com");
  });

  it("refuses plain http for a public host with a message that says what to type", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "http://pc.example.com" } }));
    expect(() => loadConfig({ home: dir, file })).toThrow(/use https:\/\/pc.example.com/);
  });
});

describe("loadConfigLenient", () => {
  it("reports every bad key and falls back to defaults for them", () => {
    writeFileSync(file, JSON.stringify({ defaultAgent: "opencode", server: { publicUrl: "http://pc.example.com", port: "eighty" }, limits: { maxSteps: 0, maxQueued: 7 } }));
    const { loaded, problems } = loadConfigLenient({ home: dir, file });
    expect(problems.map(problemLabel).sort()).toEqual(["limits.maxSteps", "server.port", "server.publicUrl"]);
    expect(problems.every((p) => p.source === "file")).toBe(true);
    expect(loaded.config).toMatchObject({ defaultAgent: "opencode", limits: { maxSteps: 80, maxQueued: 7 }, server: { port: 8787 } });
    expect(loaded.config.server.publicUrl).toBeUndefined();
  });

  it("survives a file that is not JSON, and one that is not an object", () => {
    writeFileSync(file, "{ nope");
    expect(loadConfigLenient({ home: dir, file }).problems[0]).toMatchObject({ path: ["(file)"], source: "file" });
    writeFileSync(file, "[1]");
    expect(loadConfigLenient({ home: dir, file }).problems[0]!.message).toContain("top level must be an object");
    expect(() => loadConfig({ home: dir, file })).toThrow();
  });

  it("flags a bad PENNY_CUA_HEADLESS as an environment problem", () => {
    process.env["PENNY_CUA_HEADLESS"] = "maybe";
    const { loaded, problems } = loadConfigLenient({ home: dir, file });
    expect(problems).toEqual([expect.objectContaining({ path: ["PENNY_CUA_HEADLESS"], source: "env" })]);
    expect(loaded.config.browser.headless).toBe("auto");
  });

  it("insists that a file named with --config exists, but not the default one", () => {
    expect(() => loadConfig({ home: dir, file, requireFile: true })).toThrow(/does not exist/);
    expect(loadConfig({ home: dir, file }).config.defaultAgent).toBeTruthy();
    expect(loadConfigLenient({ home: dir, file, requireFile: true }).problems[0]).toMatchObject({ path: ["(file)"] });
  });
});

describe("repairing one key", () => {
  it("validates before writing, stores the normalised value, and keeps a backup of the original", () => {
    writeFileSync(file, JSON.stringify({ server: { publicUrl: "http://pc.example.com" }, limits: { maxQueued: 7 } }));
    expect(checkConfigValue(file, ["server", "publicUrl"], "http://pc.example.com")).toMatchObject({ ok: false });
    expect(readFileSync(file, "utf8")).toContain("http://pc.example.com");

    const checked = checkConfigValue(file, ["server", "publicUrl"], "pc.aravhawk.com");
    expect(checked).toEqual({ ok: true, value: "https://pc.aravhawk.com" });
    storeConfigValue(file, ["server", "publicUrl"], "https://pc.aravhawk.com");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ server: { publicUrl: "https://pc.aravhawk.com" }, limits: { maxQueued: 7 } });
    expect(JSON.parse(readFileSync(`${file}.bak`, "utf8")).server.publicUrl).toBe("http://pc.example.com");
  });

  it("types numbers and booleans from what was typed, and removes a key on request", () => {
    writeFileSync(file, JSON.stringify({ server: { port: "eighty" } }));
    expect(checkConfigValue(file, ["server", "port"], "9000")).toEqual({ ok: true, value: 9000 });
    expect(checkConfigValue(file, ["server", "port"], "99999")).toMatchObject({ ok: false });
    storeConfigValue(file, ["server", "port"], undefined);
    expect(loadConfig({ home: dir, file }).config.server.port).toBe(8787);
  });

  it("moves an unreadable file aside", () => {
    writeFileSync(file, "{ nope");
    expect(setConfigAside(file)).toBe(`${file}.bak`);
    expect(loadConfigLenient({ home: dir, file }).problems).toEqual([]);
  });
});
