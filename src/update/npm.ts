import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { compareVersions } from "./semver.js";
import type { RollbackRecord } from "./state.js";
import { UpdateError, type Installer, type PreparedUpdate, type Run, type UpdateCheck, type UpdateSettings, type UpdateTarget } from "./types.js";

const PACKAGE = "penny-cua";
const NET_MS = 120_000;
/** The npm trusted publisher is bound to this workflow file, so a genuine release is built by it. */
export const PUBLISH_WORKFLOW = ".github/workflows/publish.yml";

interface Attestations {
  attestations?: Array<{ predicateType?: string; bundle?: { dsseEnvelope?: { payload?: string } } }>;
}

/**
 * Ties the registry's signed provenance to this exact package, version and tarball, and to this repository's publish
 * workflow. `npm audit signatures` checks that the signatures are valid; this checks what they vouch for.
 */
export function verifyProvenance(doc: Attestations, integrity: string, repository: string, version: string): void {
  const payload = doc.attestations?.find((a) => a.predicateType?.startsWith("https://slsa.dev/provenance/"))?.bundle?.dsseEnvelope?.payload;
  if (!payload) throw new UpdateError("there is no SLSA provenance attestation for this release");
  const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as {
    subject?: Array<{ name?: string; digest?: { sha512?: string } }>;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: { repository?: string; path?: string } } } };
  };
  const digest = Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
  const name = `pkg:npm/${PACKAGE}@${version}`;
  if (!statement.subject?.some((s) => s.name === name && s.digest?.sha512 === digest)) throw new UpdateError(`the provenance does not match the published tarball of ${name}`);
  const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  const built = workflow?.repository?.replace(/\.git$/, "");
  if (built !== repository.replace(/\.git$/, "")) throw new UpdateError(`the provenance says this release was built from ${built ?? "an unknown repository"}, expected ${repository}`);
  if (workflow?.path !== PUBLISH_WORKFLOW) throw new UpdateError(`the provenance says this release was built by ${workflow?.path ?? "an unknown workflow"}, expected ${PUBLISH_WORKFLOW}`);
}

interface NpmOptions {
  root: string;
  current: string;
  /** Where staged installs and the rollback copy live. */
  workDir: string;
  run: Run;
  settings: UpdateSettings;
  /** This repository's URL, as in package.json: the provenance has to name it. */
  repository: string;
  fetch?: typeof fetch;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpdateError(`could not read ${what} from npm`);
  }
}

/** Updates a global npm install: download the tarball, check it against the registry's integrity hash and signatures, run it from a staging prefix, then let npm replace the installed copy. */
export function npmInstaller({ root, current, workDir, run, settings, repository, fetch: get = fetch }: NpmOptions): Installer {
  const backup = join(workDir, "rollback", PACKAGE);
  const npm = async (args: string[], cwd?: string, timeoutMs = NET_MS): Promise<string> => {
    const res = await run("npm", args, { ...(cwd ? { cwd } : {}), timeoutMs });
    if (res.code !== 0) throw new UpdateError(`npm ${args[0]} failed: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`);
    return res.stdout;
  };

  return {
    kind: "npm",
    root,
    current,

    async check(): Promise<UpdateCheck> {
      let tags: Record<string, string>;
      try {
        tags = parseJson<Record<string, string>>(await npm(["view", PACKAGE, "dist-tags", "--json"]), "the release list");
      } catch (err) {
        return { current, available: false, message: err instanceof Error ? err.message : String(err) };
      }
      const version = settings.pin ?? (settings.channel === "edge" ? (tags["next"] ?? tags["latest"]) : tags["latest"]);
      if (!version) return { current, available: false, message: "no release is published yet" };
      const newer = settings.pin ? version !== current : compareVersions(version, current) > 0;
      return { current, latest: { version, ref: version }, available: newer, message: newer ? `${version} is available` : `up to date (${current})` };
    },

    async prepare(target: UpdateTarget): Promise<PreparedUpdate> {
      const stage = join(workDir, `npm-${target.version}`);
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(join(stage, "install"), { recursive: true });
      const discard = async (): Promise<void> => rmSync(stage, { recursive: true, force: true });
      try {
        const spec = `${PACKAGE}@${target.version}`;
        const expected = parseJson<string>(await npm(["view", spec, "dist.integrity", "--json"]), "the package checksum");
        const packed = parseJson<Array<{ filename: string }>>(await npm(["pack", spec, "--pack-destination", stage, "--json"], stage), "the downloaded package");
        const tarball = join(stage, basename(packed[0]?.filename ?? ""));
        const actual = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
        if (actual !== expected) throw new UpdateError("the downloaded package does not match the registry checksum");

        const install = join(stage, "install");
        await npm(["install", "--prefix", install, tarball, "--no-audit", "--no-fund"], stage, 10 * 60_000);
        const audit = await run("npm", ["audit", "signatures", "--json"], { cwd: install, timeoutMs: NET_MS });
        const report = audit.stdout.trim() ? parseJson<{ invalid?: Array<{ name: string }>; missing?: Array<{ name: string }> }>(audit.stdout, "the signature report") : {};
        const bad = [...(report.invalid ?? []), ...(report.missing ?? [])].some((entry) => entry.name === PACKAGE);
        if (bad || (audit.code !== 0 && settings.verify === "require")) throw new UpdateError(`the registry signature or provenance of ${spec} could not be verified`);

        const attestationUrl = (await npm(["view", spec, "dist.attestations.url", "--json"])).trim();
        if (!attestationUrl) throw new UpdateError(`${spec} has no provenance attestation; refusing to install it`);
        const res = await get(parseJson<string>(attestationUrl, "the attestation address"), { signal: AbortSignal.timeout(NET_MS) });
        if (!res.ok) throw new UpdateError(`could not fetch the provenance attestation (${res.status})`);
        verifyProvenance((await res.json()) as Attestations, expected, repository, target.version);

        const cli = join(install, "node_modules", PACKAGE, "dist", "cli", "main.js");
        const health = await run(process.execPath, [cli, "self-test"], { cwd: install, timeoutMs: 60_000 });
        if (health.code !== 0) throw new UpdateError(`the new version failed its self-test: ${(health.stderr || health.stdout).trim().split("\n")[0] ?? ""}`);

        return {
          discard,
          async swap(): Promise<RollbackRecord> {
            rmSync(dirname(backup), { recursive: true, force: true });
            mkdirSync(dirname(backup), { recursive: true });
            cpSync(root, backup, { recursive: true, verbatimSymlinks: true });
            const prefix = basename(dirname(root)) === "node_modules" ? dirname(dirname(dirname(root))) : undefined;
            await npm(["install", "-g", tarball, "--no-audit", "--no-fund", ...(prefix ? ["--prefix", prefix] : [])], undefined, 10 * 60_000);
            return { kind: "npm", root, previous: backup, from: current, to: target.version };
          },
        };
      } catch (err) {
        await discard();
        throw err;
      }
    },

    async restore(record): Promise<void> {
      if (!existsSync(record.previous)) throw new UpdateError("the previous version is no longer on disk, so it cannot be restored");
      rmSync(root, { recursive: true, force: true });
      cpSync(record.previous, root, { recursive: true, verbatimSymlinks: true });
    },
  };
}
