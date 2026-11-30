import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const main = fileURLToPath(new URL("../main.ts", import.meta.url));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-cli-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const run = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", main, "--home", home, ...args], { encoding: "utf8", env: { PATH: process.env["PATH"], HOME: home }, input: "", timeout: 60_000 });
const broken = (config: unknown) => writeFileSync(join(home, "config.json"), JSON.stringify(config));

describe("the CLI with a broken config", { timeout: 60_000 }, () => {
  it("still prints help and the version", () => {
    broken({ server: { port: "eighty" } });
    expect(run("--help").status).toBe(0);
    expect(run("--version").status).toBe(0);
  });

  it("doctor lists every bad key and still runs the other checks", () => {
    broken({ server: { publicUrl: "pc example.com", port: "eighty" } });
    const out = run("doctor");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("server.publicUrl");
    expect(out.stdout).toContain("server.port");
    expect(out.stdout).toContain("penny-cua setup");
    expect(out.stdout).toContain("Node.js");
  });

  it("other commands stop with exit 2, name every key and point at setup", () => {
    broken({ server: { port: "eighty", publicUrl: "a b" } });
    const out = run("agents");
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("server.port");
    expect(out.stderr).toContain("server.publicUrl");
    expect(out.stderr).toContain("run penny-cua setup");
  });

  it("setup --yes names the key and leaves the file as it was", () => {
    broken({ server: { port: "eighty" } });
    const before = readFileSync(join(home, "config.json"), "utf8");
    const out = run("setup", "--yes");
    expect(out.stdout).toContain("server.port");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  it("setup and init refuse an unknown --agent before touching anything", () => {
    for (const args of [["setup", "--yes", "--agent", "bogus"], ["init", "--agent", "bogus"]]) {
      const out = run(...args);
      expect(out.status).toBe(2);
      expect(out.stderr).toContain('unknown agent "bogus"');
    }
  });

  it("treats a --config file that does not exist as an error, not as silent defaults", () => {
    const out = run("--config", join(home, "nope.json"), "agents");
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("does not exist");
  });

  it("turns a bare public host into the https MCP endpoint in token snippets", () => {
    broken({ server: { publicUrl: "pc.example.com/mcp/" } });
    const out = run("token", "create", "laptop");
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("https://pc.example.com/mcp");
    expect(out.stdout).not.toContain("/mcp/mcp");
  });
});
