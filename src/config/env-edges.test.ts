import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProgram } from "../cli/program.js";
import { loadConfig } from "./load.js";
import { pennyHome } from "./paths.js";

const ENV = ["PENNY_CUA_HOME", "PENNY_CUA_CONFIG", "PENNY_CUA_HEADLESS"] as const;
let dir: string;
let saved: Partial<Record<(typeof ENV)[number], string>>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-env-"));
  saved = {};
  for (const key of ENV) {
    if (process.env[key] !== undefined) saved[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("empty environment variables mean unset", () => {
  it("ignores an empty PENNY_CUA_HOME instead of using the current directory", () => {
    process.env["PENNY_CUA_HOME"] = "";
    expect(pennyHome()).toBe(join(homedir(), ".penny-cua"));
    process.env["PENNY_CUA_HOME"] = "  ";
    expect(pennyHome()).toBe(join(homedir(), ".penny-cua"));
    process.env["PENNY_CUA_HOME"] = dir;
    expect(pennyHome()).toBe(dir);
    expect(pennyHome("/explicit")).toBe("/explicit");
  });

  it("ignores an empty PENNY_CUA_CONFIG instead of demanding a file named ''", () => {
    process.env["PENNY_CUA_CONFIG"] = "";
    const loaded = loadConfig({ home: dir });
    expect(loaded.location).toBe(join(dir, "config.json"));
  });

  it("preserves whitespace in nonblank environment paths", () => {
    const file = join(dir, "config.json ");
    writeFileSync(file, "{}");
    process.env["PENNY_CUA_HOME"] = " state ";
    process.env["PENNY_CUA_CONFIG"] = file;
    expect(pennyHome()).toBe(" state ");
    expect(loadConfig().file).toBe(file);
  });

  it("still requires a non-empty PENNY_CUA_CONFIG to exist", () => {
    process.env["PENNY_CUA_CONFIG"] = join(dir, "missing.json");
    expect(() => loadConfig({ home: dir })).toThrow(/missing\.json does not exist/);
    writeFileSync(join(dir, "missing.json"), "{}");
    expect(loadConfig({ home: dir }).file).toBe(join(dir, "missing.json"));
  });

  it("reports a whitespace-only PENNY_CUA_HEADLESS by name", () => {
    process.env["PENNY_CUA_HEADLESS"] = " ";
    expect(() => loadConfig({ home: dir })).toThrow(/PENNY_CUA_HEADLESS: must be/);
  });
});

describe("global path flags", () => {
  const parse = async (...args: string[]) => {
    const program = createProgram().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
    for (const sub of program.commands) sub.exitOverride();
    return program.parseAsync(["node", "penny-cua", ...args]);
  };

  it.each(["--config", "--home"])("rejects an empty %s instead of silently using the default", async (flag) => {
    await expect(parse(flag, "", "agents")).rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringMatching(/must not be empty/) });
  });

  it("rejects a missing value for --config", async () => {
    await expect(parse("--config")).rejects.toMatchObject({ code: "commander.optionMissingArgument" });
  });

  it("rejects unknown global flags", async () => {
    await expect(parse("--bogus", "agents")).rejects.toMatchObject({ code: "commander.unknownOption" });
  });
});
