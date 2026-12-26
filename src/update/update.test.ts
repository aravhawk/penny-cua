import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paths as makePaths, type Paths } from "../config/paths.js";
import { runExec } from "../util/exec.js";
import { gitInstaller } from "./git.js";
import { compareVersions, isStable } from "./semver.js";
import { readUpdateState } from "./state.js";
import type { Run, UpdateSettings } from "./types.js";
import { confirmBoot, guardBoot, rollbackLastUpdate, runUpdate } from "./updater.js";

describe("semver", () => {
  it("orders releases and pre-releases", () => {
    expect(compareVersions("1.2.0", "1.10.0")).toBeLessThan(0);
    expect(compareVersions("v2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("1.0.0+build5", "1.0.0")).toBe(0);
    expect(compareVersions("nonsense", "1.0.0")).toBe(0);
  });
  it("recognises stable tags", () => {
    expect(isStable("v1.2.3")).toBe(true);
    expect(isStable("v1.2.3-beta.1")).toBe(false);
    expect(isStable("latest")).toBe(false);
  });
});

let dir: string;
let origin: string;
let root: string;
let paths: Paths;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function release(version: string, opts: { tag?: boolean; badBuild?: boolean } = {}): void {
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "penny-cua", version }));
  writeFileSync(join(origin, "marker.txt"), version);
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", `release ${version}`);
  if (opts.tag !== false) git(origin, "tag", "-a", `v${version}`, "-m", version);
  writeFileSync(join(dir, "next-build.json"), JSON.stringify({ version, badBuild: Boolean(opts.badBuild) }));
}

/** Stands in for `pnpm install` and `pnpm run build`: writes the fake build output a real build would. */
const fakeRun: Run = async (command, args, opts) => {
  if (command !== "pnpm") return runExec(command, args, opts);
  const cwd = opts?.cwd ?? "";
  if (args[0] === "install") mkdirSync(join(cwd, "node_modules"), { recursive: true });
  if (args[0] === "install") writeFileSync(join(cwd, "node_modules", "dep.txt"), readFileSync(join(cwd, "marker.txt"), "utf8"));
  if (args[0] === "run") {
    const { badBuild } = JSON.parse(readFileSync(join(dir, "next-build.json"), "utf8")) as { badBuild: boolean };
    mkdirSync(join(cwd, "dist", "cli"), { recursive: true });
    writeFileSync(join(cwd, "dist", "cli", "main.js"), `if (${badBuild} && !process.argv[1].includes(".update")) process.exit(1); console.log("ok");\n`);
  }
  return { code: 0, stdout: "", stderr: "" };
};

const settings: UpdateSettings = { channel: "stable", verify: "auto" };
const installer = (over: Partial<UpdateSettings> = {}, run: Run = fakeRun, current = "1.0.0") => gitInstaller({ root, current, run, settings: { ...settings, ...over } });
const idle = async (): Promise<boolean> => true;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-update-"));
  origin = join(dir, "origin");
  root = join(dir, "install");
  paths = makePaths(join(dir, "home"));
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.name", "fixture");
  git(origin, "config", "user.email", "fixture@example.com");
  // The fixture's tags must be unsigned whatever the developer's own git config says, or "unverifiable" is not what is tested.
  for (const key of ["commit.gpgsign", "tag.gpgsign", "tag.forceSignAnnotated"]) git(origin, "config", key, "false");
  release("1.0.0", { tag: false });
  git(dir, "clone", "-q", origin, root);
  git(root, "config", "user.name", "fixture");
  git(root, "config", "user.email", "fixture@example.com");
  mkdirSync(join(root, "dist", "cli"), { recursive: true });
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "dist", "cli", "main.js"), 'console.log("ok");\n');
  writeFileSync(join(root, "node_modules", "dep.txt"), "1.0.0");
  writeFileSync(join(root, ".git", "info", "exclude"), "dist\nnode_modules\n.update\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("git installs", () => {
  it("reports nothing to do before any release is tagged", async () => {
    expect(await installer().check()).toMatchObject({ available: false, message: "no release has been tagged yet" });
  });

  it("updates to the newest stable tag and keeps the old build for rollback", async () => {
    release("1.1.0");
    release("1.2.0-rc.1");
    const outcome = await runUpdate(installer(), paths, { idle });
    expect(outcome).toMatchObject({ status: "updated", from: "1.0.0", to: "1.1.0" });
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.1.0");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.1.0");
    expect(git(root, "describe", "--tags")).toBe("v1.1.0");
    expect(readUpdateState(paths.home).pending?.record.to).toBe("1.1.0");

    confirmBoot(paths);
    expect(readUpdateState(paths.home).pending).toBeUndefined();
    expect(await rollbackLastUpdate(installer(), paths)).toContain("1.0.0");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.0.0");
    expect(existsSync(join(root, "marker.txt"))).toBe(true);
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
  });

  it("builds with pnpm, and says how to get it when it is missing, before touching anything", async () => {
    release("1.1.0");
    const calls: string[] = [];
    const noPnpm: Run = async (command, args, opts) => (calls.push([command, ...args].join(" ")), command === "pnpm" ? { code: null, stdout: "", stderr: "spawn pnpm ENOENT" } : fakeRun(command, args, opts));
    const outcome = await runUpdate(installer({}, noPnpm), paths, { idle });
    expect(outcome.status).toBe("failed");
    expect(outcome.message).toMatch(/pnpm is required.*corepack enable/);
    expect(calls.filter((c) => c.startsWith("pnpm"))).toEqual(["pnpm --version"]);
    expect(existsSync(join(root, ".update", "stage"))).toBe(false);
    expect(git(root, "describe", "--tags", "--always")).not.toBe("v1.1.0");

    calls.length = 0;
    const spy: Run = async (command, args, opts) => (calls.push([command, ...args].join(" ")), fakeRun(command, args, opts));
    await runUpdate(installer({}, spy), paths, { idle });
    expect(calls.filter((c) => c.startsWith("pnpm") || c.startsWith("npm "))).toEqual(["pnpm --version", "pnpm install --frozen-lockfile", "pnpm run build"]);
  });

  it("stays put when already current", async () => {
    release("1.1.0");
    await runUpdate(installer(), paths, { idle });
    expect((await runUpdate(installer({}, fakeRun, "1.1.0"), paths, { idle })).status).toBe("current");
  });

  it("never updates while a task is running", async () => {
    release("1.1.0");
    const outcome = await runUpdate(installer(), paths, { idle: async () => false });
    expect(outcome.status).toBe("deferred");
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
  });

  it("does not update when a task starts while the new version is being built", async () => {
    release("1.1.0");
    let calls = 0;
    const outcome = await runUpdate(installer(), paths, { idle: async () => ++calls < 2 });
    expect(outcome.status).toBe("deferred");
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
    expect(existsSync(join(root, ".update", "stage"))).toBe(false);
  });

  it("refuses a checkout with local changes", async () => {
    release("1.1.0");
    writeFileSync(join(root, "marker.txt"), "edited");
    const outcome = await runUpdate(installer(), paths, { idle });
    expect(outcome).toMatchObject({ status: "failed" });
    expect(outcome.message).toContain("local changes");
  });

  it("keeps the last confirmed rollback when a later update is deferred after staging", async () => {
    release("1.1.0");
    expect((await runUpdate(installer(), paths, { idle })).status).toBe("updated");
    confirmBoot(paths);

    release("1.2.0");
    const current = installer({}, fakeRun, "1.1.0");
    let checks = 0;
    expect((await runUpdate(current, paths, { idle: async () => ++checks === 1 })).status).toBe("deferred");
    await rollbackLastUpdate(current, paths);
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.0.0");
  });

  it("refuses rollback without losing local edits or consuming the backup", async () => {
    release("1.1.0");
    await runUpdate(installer(), paths, { idle });
    confirmBoot(paths);
    const current = installer({}, fakeRun, "1.1.0");
    writeFileSync(join(root, "marker.txt"), "edited");
    await expect(rollbackLastUpdate(current, paths)).rejects.toThrow(/local changes/);
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("edited");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.1.0");

    git(root, "restore", "marker.txt");
    await expect(rollbackLastUpdate(current, paths)).resolves.toContain("1.0.0");
  });

  it("leaves the build and backup intact if rollback would overwrite an untracked file", async () => {
    git(origin, "mv", "marker.txt", "old.txt");
    release("1.1.0");
    await runUpdate(installer(), paths, { idle });
    confirmBoot(paths);
    git(origin, "rm", "old.txt");
    release("1.2.0");
    await runUpdate(installer({}, fakeRun, "1.1.0"), paths, { idle });
    confirmBoot(paths);
    writeFileSync(join(root, "old.txt"), "local");
    await expect(rollbackLastUpdate(installer({}, fakeRun, "1.2.0"), paths)).rejects.toThrow();
    expect(readFileSync(join(root, "old.txt"), "utf8")).toBe("local");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.2.0");
    expect(readFileSync(join(root, ".update", "previous", "node_modules", "dep.txt"), "utf8")).toBe("1.1.0");
  });

  it("rolls back automatically when the new build fails its health check", async () => {
    release("1.1.0", { badBuild: true });
    const outcome = await runUpdate(installer(), paths, { idle });
    expect(outcome.status).toBe("rolled_back");
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
    expect(readFileSync(join(root, "node_modules", "dep.txt"), "utf8")).toBe("1.0.0");
    expect(readUpdateState(paths.home).pending).toBeUndefined();
  });

  it("does not install a build that fails its self-test in staging", async () => {
    release("1.1.0");
    const failing: Run = async (command, args, opts) => (args.includes("self-test") ? { code: 1, stdout: "", stderr: "boom" } : fakeRun(command, args, opts));
    const outcome = await runUpdate(installer({}, failing), paths, { idle });
    expect(outcome.status).toBe("failed");
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
    expect(existsSync(join(root, ".update", "stage"))).toBe(false);
  });

  it("refuses unverifiable tags when verification is required", async () => {
    release("1.1.0");
    const outcome = await runUpdate(installer({ verify: "require" }), paths, { idle });
    expect(outcome.status).toBe("failed");
    expect(outcome.message).toContain("signature");
  });

  it("follows the newest commit on the edge channel and honours a pin", async () => {
    release("1.1.0", { tag: false });
    expect((await installer({ channel: "edge" }).check()).available).toBe(true);
    const tagged = git(origin, "rev-parse", "HEAD");
    release("1.2.0", { tag: false });
    const pinned = await installer({ pin: tagged }).check();
    expect(pinned).toMatchObject({ available: true, latest: { version: "1.1.0" } });
  });

  it("rolls the new version back after it keeps failing to start", async () => {
    release("1.1.0");
    await runUpdate(installer(), paths, { idle });
    expect(await guardBoot(installer(), paths)).toBe(false);
    expect(await guardBoot(installer(), paths)).toBe(false);
    expect(await guardBoot(installer(), paths)).toBe(false);
    expect(await guardBoot(installer(), paths)).toBe(true);
    expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("1.0.0");
    expect(readUpdateState(paths.home).pending).toBeUndefined();
  });

  it("cannot update an install that is neither a checkout nor a global package", async () => {
    expect((await runUpdate(undefined, paths, { idle })).status).toBe("unsupported");
  });
});
