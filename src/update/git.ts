import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, isStable } from "./semver.js";
import type { RollbackRecord } from "./state.js";
import { UpdateError, type Installer, type PreparedUpdate, type Run, type UpdateCheck, type UpdateSettings, type UpdateTarget } from "./types.js";

const BUILD_DIRS = ["dist", "node_modules"];
const FETCH_MS = 60_000;
const BUILD_MS = 15 * 60_000;
const PNPM_MISSING = 'pnpm is required to update a from-source install, and it was not found. Install pnpm (https://pnpm.io/installation) or run "corepack enable" if Corepack is installed, then update again.';

interface GitOptions {
  root: string;
  current: string;
  run: Run;
  settings: UpdateSettings;
}

/** Updates a git checkout (a from-source install): stage the target in a worktree, build and test it there, then fast-forward and swap the build output. */
export function gitInstaller({ root, current, run, settings }: GitOptions): Installer {
  const stageRoot = join(root, ".update");
  const stage = join(stageRoot, "stage");
  const previous = join(stageRoot, "previous");
  const git = async (args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<string> => {
    const res = await run("git", args, { cwd: opts.cwd ?? root, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    if (res.code !== 0) throw new UpdateError(`git ${args[0]} failed: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`);
    return res.stdout.trim();
  };
  const versionAt = async (ref: string): Promise<string> => (JSON.parse(await git(["show", `${ref}:package.json`])) as { version: string }).version;

  async function requireCleanCheckout(): Promise<void> {
    if ((await git(["status", "--porcelain", "--untracked-files=no"])) !== "") throw new UpdateError("the checkout has local changes; commit or stash them first");
  }

  async function resolveTarget(): Promise<UpdateTarget | undefined> {
    if (settings.pin) return { ref: settings.pin, version: await versionAt(settings.pin) };
    if (settings.channel === "edge") {
      const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "origin/main");
      return { ref: head, version: await versionAt(head) };
    }
    const tags = (await git(["tag", "--list", "v*", "--sort=-v:refname"])).split("\n").filter((tag) => isStable(tag));
    const tag = tags[0];
    return tag ? { ref: tag, version: tag.replace(/^v/, "") } : undefined;
  }

  async function verifyTag(ref: string): Promise<void> {
    const isTag = (await run("git", ["rev-parse", "-q", "--verify", `refs/tags/${ref}`], { cwd: root })).code === 0;
    if (!isTag) {
      if (settings.verify === "require") throw new UpdateError(`${ref} is not a signed release tag, and update.verify is "require"`);
      return;
    }
    const verified = await run("git", ["verify-tag", ref], { cwd: root });
    if (verified.code === 0) return;
    const signed = /BEGIN (PGP|SSH) SIGNATURE/.test(await git(["cat-file", "tag", ref]));
    if (signed || settings.verify === "require") throw new UpdateError(`the signature on ${ref} could not be verified`);
  }

  return {
    kind: "git",
    root,
    current,

    async check(): Promise<UpdateCheck> {
      const fetched = await run("git", ["fetch", "--tags", "--prune", "--quiet", "origin"], { cwd: root, timeoutMs: FETCH_MS });
      if (fetched.code !== 0) return { current, available: false, message: `could not reach the remote: ${fetched.stderr.trim().split("\n")[0] ?? "git fetch failed"}` };
      const latest = await resolveTarget();
      if (!latest) return { current, available: false, message: "no release has been tagged yet" };
      const newer =
        settings.channel === "edge" || settings.pin ? Number(await git(["rev-list", "--count", `HEAD..${latest.ref}`])) > 0 : compareVersions(latest.version, current) > 0;
      return { current, latest, available: newer, message: newer ? `${latest.version} is available` : `up to date (${current})` };
    },

    async prepare(target): Promise<PreparedUpdate> {
      if ((await run("pnpm", ["--version"], { cwd: root })).code !== 0) throw new UpdateError(PNPM_MISSING);
      await requireCleanCheckout();
      if ((await run("git", ["merge-base", "--is-ancestor", "HEAD", target.ref], { cwd: root })).code !== 0) throw new UpdateError(`${target.ref} is not a fast-forward of this checkout`);
      await verifyTag(target.ref);

      // A failed or deferred build must leave the last confirmed rollback available.
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(stageRoot, { recursive: true });
      await run("git", ["worktree", "prune"], { cwd: root });
      await git(["worktree", "add", "--detach", stage, target.ref]);
      const discard = async (): Promise<void> => {
        await run("git", ["worktree", "remove", "--force", stage], { cwd: root });
        rmSync(stage, { recursive: true, force: true });
      };
      try {
        for (const [command, args] of [["pnpm", ["install", "--frozen-lockfile"]], ["pnpm", ["run", "build"]]] as const) {
          const res = await run(command, [...args], { cwd: stage, timeoutMs: BUILD_MS });
          if (res.code !== 0) throw new UpdateError(`${command} ${args[0]} failed in the staged copy: ${(res.stderr || res.stdout).trim().split("\n").slice(-3).join(" ")}`);
        }
        const health = await run(process.execPath, [join(stage, "dist", "cli", "main.js"), "self-test"], { cwd: stage, timeoutMs: 60_000 });
        if (health.code !== 0) throw new UpdateError(`the staged build failed its self-test: ${(health.stderr || health.stdout).trim().split("\n")[0] ?? ""}`);
      } catch (err) {
        await discard();
        throw err;
      }

      return {
        discard,
        async swap(): Promise<RollbackRecord> {
          await requireCleanCheckout();
          const head = await git(["rev-parse", "HEAD"]);
          const outgoing = mkdtempSync(join(stage, ".outgoing-"));
          await git(["merge", "--ff-only", target.ref]);
          const record: RollbackRecord = { kind: "git", root, previous: head, from: current, to: target.version };
          try {
            for (const dir of BUILD_DIRS) {
              if (existsSync(join(root, dir))) renameSync(join(root, dir), join(outgoing, dir));
              renameSync(join(stage, dir), join(root, dir));
            }
            rmSync(previous, { recursive: true, force: true });
            renameSync(outgoing, previous);
          } catch (err) {
            for (const dir of BUILD_DIRS) {
              if (!existsSync(join(outgoing, dir))) continue;
              rmSync(join(root, dir), { recursive: true, force: true });
              renameSync(join(outgoing, dir), join(root, dir));
            }
            await git(["reset", "--keep", head]);
            throw err;
          }
          return record;
        },
      };
    },

    async restore(record): Promise<void> {
      if (!BUILD_DIRS.every((dir) => existsSync(join(previous, dir)))) throw new UpdateError("the previous build is no longer on disk, so it cannot be restored");
      await requireCleanCheckout();
      // Let Git reject untracked path conflicts before replacing either build directory.
      await git(["reset", "--keep", record.previous]);
      for (const dir of BUILD_DIRS) {
        rmSync(join(root, dir), { recursive: true, force: true });
        renameSync(join(previous, dir), join(root, dir));
      }
    },
  };
}

