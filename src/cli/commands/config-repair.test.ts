import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const main = fileURLToPath(new URL("../main.ts", import.meta.url));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-repair-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const run = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", main, "--home", home, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home },
    input: "",
  });
const broken = (config: unknown) => writeFileSync(join(home, "config.json"), JSON.stringify(config));

describe("a broken config does not lock out the commands that fix it", () => {
  it("doctor lists every bad key and still runs the other checks", () => {
    broken({ server: { publicUrl: "http://pc.example.com", port: "eighty" } });
    const out = run("doctor");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("server.publicUrl: use https://pc.example.com");
    expect(out.stdout).toContain("server.port");
    expect(out.stdout).toContain("penny-cua setup");
    expect(out.stdout).toContain("Node.js");
  });

  it("other commands fail with the key and point at setup", () => {
    broken({ server: { port: "eighty" } });
    const out = run("info");
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("server.port");
    expect(out.stderr).toContain("run penny-cua setup");
  });

  it("setup --yes names the key and file and leaves the file as it was", () => {
    broken({ server: { port: "eighty" } });
    const before = readFileSync(join(home, "config.json"), "utf8");
    const out = run("setup", "--yes");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("Fix server.port in");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  it("setup rejects an unknown --agent before touching anything", () => {
    const out = run("setup", "--yes", "--agent", "bogus");
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('unknown agent "bogus"');
  });

  it("init refuses an unknown agent instead of writing it as the default", () => {
    const out = run("init", "--agent", "bogus");
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('unknown agent "bogus"');
  });

  it("a config file named with --config that does not exist is an error, not silent defaults", () => {
    const out = spawnSync(process.execPath, ["--import", "tsx", main, "--home", home, "--config", join(home, "nope.json"), "info"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("does not exist");
  });
});
