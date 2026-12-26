import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import { errorMessage } from "../util/errors.js";
import { runExec } from "../util/exec.js";
import { gitInstaller } from "./git.js";
import { npmInstaller } from "./npm.js";
import { readUpdateState, writeUpdateState, type RollbackRecord } from "./state.js";
import { UpdateError, type Installer, type Run, type UpdateCheck, type UpdateSettings } from "./types.js";

/** A new version that has not stayed up for this long, or has needed this many starts, is rolled back. */
export const MAX_BOOT_ATTEMPTS = 3;

export interface InstallInfo {
  kind: "git" | "npm" | "unknown";
  root: string;
  version: string;
}

/**
 * Where this copy of penny-cua lives and how it was installed. Only a git checkout and a global npm install
 * (<prefix>/lib/node_modules/penny-cua) update themselves; a project dependency or an npx copy does not.
 */
export function detectInstall(entry: string = fileURLToPath(import.meta.url)): InstallInfo {
  let root = dirname(entry);
  while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  if (existsSync(join(root, ".git"))) return { kind: "git", root, version };
  const [lib, modules] = root.split(/[\\/]/).slice(-3, -1);
  if (lib === "lib" && modules === "node_modules") return { kind: "npm", root, version };
  return { kind: "unknown", root, version };
}

/** The repository URL of the installed package, as written in its package.json. */
function repositoryOf(root: string): string {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { repository?: { url?: string } };
  return (pkg.repository?.url ?? "").replace(/^git\+/, "").replace(/\.git$/, "");
}

export function updateSettings(config: Config): UpdateSettings {
  const { channel, pin, verify } = config.update;
  return { channel, verify, ...(pin ? { pin } : {}) };
}

export function createInstaller(config: Config, paths: Paths, opts: { install?: InstallInfo; run?: Run } = {}): Installer | undefined {
  const install = opts.install ?? detectInstall();
  const run = opts.run ?? runExec;
  const settings = updateSettings(config);
  if (install.kind === "git") return gitInstaller({ root: install.root, current: install.version, run, settings });
  if (install.kind === "npm") return npmInstaller({ root: install.root, current: install.version, workDir: join(paths.home, "update"), run, settings, repository: repositoryOf(install.root) });
  return undefined;
}

export type UpdateOutcome =
  | { status: "unsupported" | "current" | "deferred" | "failed" | "rolled_back"; message: string }
  | { status: "updated"; message: string; from: string; to: string };

/**
 * Check for a newer version and install it safely: only while `idle` says no task is running,
 * staged and verified before the installed copy is touched, health-checked after the swap, and
 * rolled back automatically if anything fails.
 */
export async function runUpdate(installer: Installer | undefined, paths: Paths, opts: { idle: () => Promise<boolean>; checkOnly?: boolean }): Promise<UpdateOutcome & { check?: UpdateCheck }> {
  if (!installer) return { status: "unsupported", message: "this installation cannot update itself (not a git checkout or a global npm install)" };
  const check = await installer.check();
  const state = readUpdateState(paths.home);
  writeUpdateState(paths.home, { ...state, lastCheck: { at: new Date().toISOString(), ...(check.latest ? { latest: check.latest.version } : {}), message: check.message } });
  if (!check.available || !check.latest || opts.checkOnly) return { status: "current", message: check.message, check };
  if (!(await opts.idle())) return { status: "deferred", message: `${check.latest.version} is available, but tasks are running; will retry when idle`, check };

  let prepared;
  try {
    prepared = await installer.prepare(check.latest);
  } catch (err) {
    return { status: "failed", message: `not updating to ${check.latest.version}: ${errorMessage(err)}`, check };
  }
  if (!(await opts.idle())) {
    await prepared.discard();
    return { status: "deferred", message: "a task started while the update was being prepared; will retry when idle", check };
  }

  let record: RollbackRecord;
  try {
    record = await prepared.swap();
  } catch (err) {
    await prepared.discard();
    return { status: "failed", message: `the update could not be installed: ${errorMessage(err)}`, check };
  }
  const entry = join(installer.root, "dist", "cli", "main.js");
  writeUpdateState(paths.home, { ...readUpdateState(paths.home), pending: { record, attempts: 0 } });
  const health = await runExec(process.execPath, [entry, "self-test"], { timeoutMs: 60_000 });
  await prepared.discard();
  if (health.code !== 0) {
    try {
      await installer.restore(record);
    } catch (err) {
      return { status: "failed", message: `${check.latest.version} failed its health check after installing, and restoring ${record.from} failed too: ${errorMessage(err)}. Reinstall penny-cua.`, check };
    }
    const { pending: _pending, ...rest } = readUpdateState(paths.home);
    writeUpdateState(paths.home, rest);
    return { status: "rolled_back", message: `${check.latest.version} failed its health check after installing and was rolled back`, check };
  }
  return { status: "updated", message: `updated ${record.from} -> ${record.to}`, from: record.from, to: record.to, check };
}

/** Different package prefixes and source checkouts can share one Penny home. */
function ownsRollback(install: Pick<InstallInfo, "kind" | "root">, record: RollbackRecord): boolean {
  return install.kind === record.kind && install.root === record.root;
}

/**
 * Called first thing in the daemon. After an update, counts starts of the new version; when it keeps
 * failing to start, restores the previous version. Returns true when it did, and the process should exit so the service restarts.
 */
export async function guardBoot(installer: Installer | undefined, paths: Paths): Promise<boolean> {
  const state = readUpdateState(paths.home);
  if (!installer || !state.pending || !ownsRollback(installer, state.pending.record)) return false;
  const attempts = state.pending.attempts + 1;
  if (attempts <= MAX_BOOT_ATTEMPTS) {
    writeUpdateState(paths.home, { ...state, pending: { ...state.pending, attempts } });
    return false;
  }
  await installer.restore(state.pending.record);
  const { pending: _pending, ...rest } = state;
  writeUpdateState(paths.home, rest);
  return true;
}

/** The new version has run long enough: keep it, and keep the rollback data for `penny-cua update --rollback`. */
export function confirmBoot(paths: Paths, currentInstall?: () => Pick<InstallInfo, "kind" | "root">): void {
  const state = readUpdateState(paths.home);
  if (!state.pending || (currentInstall && !ownsRollback(currentInstall(), state.pending.record))) return;
  const { pending, ...rest } = state;
  writeUpdateState(paths.home, { ...rest, lastRollback: pending.record });
}

export async function rollbackLastUpdate(installer: Installer | undefined, paths: Paths): Promise<string> {
  const state = readUpdateState(paths.home);
  const record = state.pending?.record ?? state.lastRollback;
  if (!installer || !record) throw new UpdateError("there is no update to roll back");
  if (!ownsRollback(installer, record)) throw new UpdateError(`the last update belongs to a different installation (${record.kind} at ${record.root})`);
  await installer.restore(record);
  const { pending: _pending, lastRollback: _last, ...rest } = state;
  writeUpdateState(paths.home, rest);
  return `restored ${record.from}`;
}
