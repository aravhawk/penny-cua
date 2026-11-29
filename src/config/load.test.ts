import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "./load.js";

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
