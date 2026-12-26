import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paths as makePaths, type Paths } from "../config/paths.js";
import { runExec } from "../util/exec.js";
import { npmInstaller } from "./npm.js";
import { readUpdateState, writeUpdateState } from "./state.js";
import type { Run, UpdateSettings } from "./types.js";
import { confirmBoot, detectInstall, guardBoot, MAX_BOOT_ATTEMPTS, rollbackLastUpdate, runUpdate } from "./updater.js";

const TARBALL = "tarball bytes";
const integrity = (bytes: string): string => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

let dir: string;
let root: string;
let paths: Paths;
let calls: string[][];

const REPO = "https://github.com/aravhawk/penny-cua";

interface Attest {
  name?: string;
  version?: string;
  repository?: string;
  path?: string;
  digest?: string;
}

const attestation = (a: Attest = {}) => {
  const statement = {
    subject: [{ name: `pkg:npm/${a.name ?? "penny-cua"}@${a.version ?? "1.1.0"}`, digest: { sha512: Buffer.from((a.digest ?? integrity(TARBALL)).slice(7), "base64").toString("hex") } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository: a.repository ?? REPO, path: a.path ?? ".github/workflows/publish.yml" } } } },
  };
  return { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] };
};

interface Behaviour {
  /** What the registry attests; null means the release has no attestation. */
  attest?: Attest | null;
  registryIntegrity?: string;
  audit?: { code: number; stdout: string };
  tags?: Record<string, string>;
}

function fakeNpm(b: Behaviour = {}): Run {
  return async (command, args, opts) => {
    if (command !== "npm") return runExec(command, args, opts);
    calls.push(args);
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "view" && args[2] === "dist-tags") return ok(JSON.stringify(b.tags ?? { latest: "1.1.0", next: "1.2.0-rc.1" }));
    if (args[0] === "view" && args[2] === "dist.attestations.url") return ok(b.attest === null ? "" : JSON.stringify("https://registry.example/att"));
    if (args[0] === "view") return ok(JSON.stringify(b.registryIntegrity ?? integrity(TARBALL)));
    if (args[0] === "pack") {
      writeFileSync(join(args[3] as string, "penny-cua-1.1.0.tgz"), TARBALL);
      return ok(JSON.stringify([{ filename: "penny-cua-1.1.0.tgz" }]));
    }
    if (args[0] === "audit") return { ...(b.audit ?? { code: 0, stdout: '{"invalid":[],"missing":[]}' }), stderr: "" };
    if (args[0] === "install" && args.includes("-g")) {
      writeFileSync(join(root, "version.txt"), "1.1.0");
      return ok("");
    }
    if (args[0] === "install") {
      const cli = join(args[2] as string, "node_modules", "penny-cua", "dist", "cli");
      mkdirSync(cli, { recursive: true });
      writeFileSync(join(cli, "main.js"), 'console.log("ok");\n');
      return ok("");
    }
    return { code: 1, stdout: "", stderr: "unexpected npm call" };
  };
}

const settings: UpdateSettings = { channel: "stable", verify: "auto" };
const installer = (b: Behaviour = {}, over: Partial<UpdateSettings> = {}) =>
  npmInstaller({
    root,
    current: "1.0.0",
    workDir: join(dir, "work"),
    run: fakeNpm(b),
    settings: { ...settings, ...over },
    repository: REPO,
    fetch: async () => Response.json(attestation(b.attest ?? {})),
  });
const idle = async (): Promise<boolean> => true;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-npm-"));
  root = join(dir, "lib", "node_modules", "penny-cua");
  paths = makePaths(join(dir, "home"));
  calls = [];
  mkdirSync(join(root, "dist", "cli"), { recursive: true });
  writeFileSync(join(root, "dist", "cli", "main.js"), 'console.log("ok");\n');
  writeFileSync(join(root, "version.txt"), "1.0.0");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("detectInstall", () => {
  const at = (...parts: string[]): string => {
    const pkg = join(dir, ...parts);
    mkdirSync(join(pkg, "dist", "update"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "1.0.0" }));
    return join(pkg, "dist", "update", "updater.js");
  };

  it("treats only a global install as an npm install that may update itself", () => {
    expect(detectInstall(at("usr", "lib", "node_modules", "penny-cua")).kind).toBe("npm");
    expect(detectInstall(at("project", "node_modules", "penny-cua")).kind).toBe("unknown");
    expect(detectInstall(at(".npm", "_npx", "3f2a", "node_modules", "penny-cua")).kind).toBe("unknown");
  });
});

describe("installations sharing a Penny home", () => {
  function otherBackup() {
    const previous = join(dir, "backup");
    mkdirSync(previous);
    writeFileSync(join(previous, "version.txt"), "0.9.0");
    return { kind: "npm" as const, root: join(dir, "other-prefix"), previous, from: "0.9.0", to: "1.0.0" };
  }

  it("does not replace this package with another prefix's rollback copy", async () => {
    const lastRollback = otherBackup();
    writeUpdateState(paths.home, { lastRollback });
    await expect(rollbackLastUpdate(installer(), paths)).rejects.toThrow(/different installation/);
    expect(readFileSync(join(root, "version.txt"), "utf8")).toBe("1.0.0");
    expect(readUpdateState(paths.home).lastRollback).toEqual(lastRollback);
  });

  it("does not trigger crash recovery or confirm a boot for another prefix", async () => {
    const pending = { record: otherBackup(), attempts: MAX_BOOT_ATTEMPTS };
    writeUpdateState(paths.home, { pending });
    expect(await guardBoot(installer(), paths)).toBe(false);
    confirmBoot(paths, installer);
    expect(readUpdateState(paths.home).pending).toEqual(pending);
    expect(readFileSync(join(root, "version.txt"), "utf8")).toBe("1.0.0");
  });
});

describe("npm installs", () => {
  it("uses the latest tag on stable and the next tag on edge", async () => {
    expect(await installer().check()).toMatchObject({ available: true, latest: { version: "1.1.0" } });
    expect(await installer({}, { channel: "edge" }).check()).toMatchObject({ available: true, latest: { version: "1.2.0-rc.1" } });
    expect(await installer({ tags: { latest: "1.0.0" } }).check()).toMatchObject({ available: false });
    expect(await installer({}, { pin: "1.0.0" }).check()).toMatchObject({ available: false });
  });

  it("verifies the checksum and signatures, then installs the verified tarball globally with the old copy kept", async () => {
    const outcome = await runUpdate(installer(), paths, { idle });
    expect(outcome).toMatchObject({ status: "updated", from: "1.0.0", to: "1.1.0" });
    const global = calls.find((c) => c.includes("-g"));
    expect(global?.[2]).toBe(join(dir, "work", "npm-1.1.0", "penny-cua-1.1.0.tgz"));
    expect(global).toContain(join(dir));
    expect(readFileSync(join(root, "version.txt"), "utf8")).toBe("1.1.0");
  });

  it("restores the previous copy on rollback", async () => {
    await runUpdate(installer(), paths, { idle });
    const record = JSON.parse(readFileSync(join(paths.home, "update.json"), "utf8")).pending.record;
    expect(readFileSync(join(record.previous, "version.txt"), "utf8")).toBe("1.0.0");
    await installer().restore(record);
    expect(readFileSync(join(root, "version.txt"), "utf8")).toBe("1.0.0");
  });

  it("rejects a tarball that does not match the registry checksum", async () => {
    const outcome = await runUpdate(installer({ registryIntegrity: integrity("something else") }), paths, { idle });
    expect(outcome).toMatchObject({ status: "failed" });
    expect(outcome.message).toContain("checksum");
    expect(readFileSync(join(root, "version.txt"), "utf8")).toBe("1.0.0");
    expect(calls.some((c) => c.includes("-g"))).toBe(false);
  });

  it("rejects a package whose registry signature is invalid", async () => {
    const audit = { code: 1, stdout: JSON.stringify({ invalid: [{ name: "penny-cua" }], missing: [] }) };
    const outcome = await runUpdate(installer({ audit }), paths, { idle });
    expect(outcome.status).toBe("failed");
    expect(outcome.message).toContain("signature");
    expect(calls.some((c) => c.includes("-g"))).toBe(false);
    expect(existsSync(join(dir, "work", "npm-1.1.0"))).toBe(false);
  });

  it("refuses a release without a provenance attestation, whatever update.verify says", async () => {
    for (const verify of ["auto", "require"] as const) {
      const outcome = await runUpdate(installer({ attest: null }, { verify }), paths, { idle });
      expect(outcome.status).toBe("failed");
      expect(outcome.message).toContain("no provenance attestation");
    }
    expect(calls.some((c) => c.includes("-g"))).toBe(false);
  });

  it("refuses a release that is not this package, this version, this repository or this workflow", async () => {
    const cases: Array<[Attest, RegExp]> = [
      [{ name: "@evil/penny-cua" }, /does not match the published tarball of pkg:npm\/penny-cua@1\.1\.0/],
      [{ name: "penny-cua-fork" }, /does not match the published tarball/],
      [{ version: "1.0.0" }, /does not match the published tarball/],
      [{ digest: integrity("another tarball") }, /does not match the published tarball/],
      [{ repository: "https://github.com/evil/penny-cua" }, /built from https:\/\/github\.com\/evil\/penny-cua, expected https:\/\/github\.com\/aravhawk\/penny-cua/],
      [{ path: ".github/workflows/other.yml" }, /built by \.github\/workflows\/other\.yml, expected \.github\/workflows\/publish\.yml/],
    ];
    for (const [attest, message] of cases) {
      const outcome = await runUpdate(installer({ attest }), paths, { idle });
      expect(outcome.status).toBe("failed");
      expect(outcome.message).toMatch(message);
    }
    expect(calls.some((c) => c.includes("-g"))).toBe(false);
  });

  it("tolerates an audit failure that is not about penny-cua, unless verification is required", async () => {
    const audit = { code: 1, stdout: JSON.stringify({ invalid: [{ name: "left-pad" }], missing: [] }) };
    expect((await runUpdate(installer({ audit }), paths, { idle })).status).toBe("updated");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "main.js"), 'console.log("ok");\n');
    expect((await runUpdate(installer({ audit }, { verify: "require" }), paths, { idle })).status).toBe("failed");
  });
});
