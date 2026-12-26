import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { writeFileAtomic } from "../util/fs.js";
import { PennyError } from "../util/errors.js";
import { configSchema, type Config, type ConfigInput } from "./schema.js";
import { paths, pennyHome, type Paths } from "./paths.js";

/** One thing wrong with the configuration. An empty path means the whole file; `env` names an environment variable instead of a key. */
export interface ConfigIssue {
  path: string[];
  message: string;
  env?: string;
}

export interface LoadedConfig {
  config: Config;
  paths: Paths;
  /** Config file that was read, when it exists. */
  file?: string;
  /** Where the config file lives (read from, and where setup writes), whether or not it exists. */
  location: string;
  /** Present only from {@link loadConfigLenient}: settings that were ignored because they are invalid. */
  issues?: ConfigIssue[];
}

export const formatIssue = (issue: ConfigIssue): string => `${issue.env ?? (issue.path.join(".") || "(file)")}: ${issue.message}`;

/** The configuration cannot be used. Carries every problem, so the CLI can name them all. */
export class ConfigError extends PennyError {
  constructor(
    readonly issues: ConfigIssue[],
    readonly location: string,
  ) {
    super(`the configuration is invalid:\n${issues.map((i) => `  ${formatIssue(i)}`).join("\n")}`, "config_invalid", 400, `run penny-cua setup to repair it, or edit ${location} (docs/CONFIGURATION.md)`);
  }
}

/** `requireFile`: a file named by `file` must exist (the CLI's --config); one named by PENNY_CUA_CONFIG always must. */
type LoadOptions = { file?: string; home?: string; overrides?: ConfigInput; requireFile?: boolean };

/** Strip // line comments so users can annotate config.json (JSONC-lite). */
function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Overlay `over` on `base`, descending into plain objects so a partial override keeps its sibling settings. */
function mergeConfig(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) continue;
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(value) ? mergeConfig(current, value) : value;
  }
  return out;
}

const HEADLESS_ENV: Record<string, boolean | "auto"> = { "1": true, true: true, "0": false, false: false, auto: "auto" };

/** The config file exactly as written (comments stripped), or an empty object when there is none. Throws when it is not a JSON object. */
export function readRawConfig(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const parsed = parseJsonc(readFileSync(file, "utf8"));
  if (!isPlainObject(parsed)) throw new Error("the top level must be a JSON object");
  return parsed;
}

interface Inputs {
  p: Paths;
  location: string;
  raw: Record<string, unknown>;
  tree: Record<string, unknown>;
  issues: ConfigIssue[];
}

/** Read the file, PENNY_CUA_HEADLESS and overrides; problems with the inputs themselves are returned, never thrown. */
function readInputs(opts: LoadOptions): Inputs {
  const p = paths(pennyHome(opts.home));
  // An empty PENNY_CUA_CONFIG means unset, not a file named "".
  const config = process.env["PENNY_CUA_CONFIG"];
  const explicit = opts.file ?? (config?.trim() ? config : undefined);
  const location = explicit ?? p.config;
  const issues: ConfigIssue[] = [];
  let raw: Record<string, unknown> = {};
  const mustExist = opts.file ? opts.requireFile : explicit !== undefined;
  if (mustExist && !existsSync(location)) issues.push({ path: [], message: `config file ${location} does not exist` });
  try {
    raw = readRawConfig(location);
  } catch (err) {
    issues.push({ path: [], message: `${location} cannot be read: ${err instanceof Error ? err.message : String(err)}` });
  }
  let tree = raw;
  const envValue = process.env["PENNY_CUA_HEADLESS"];
  if (envValue) {
    const headless = HEADLESS_ENV[envValue.trim().toLowerCase()];
    if (headless === undefined) issues.push({ path: [], env: "PENNY_CUA_HEADLESS", message: `must be 1, true, 0, false or auto (got "${envValue}")` });
    else tree = mergeConfig(tree, { browser: { headless } });
  }
  tree = mergeConfig(tree, (opts.overrides ?? {}) as Record<string, unknown>);
  return { p, location, raw, tree: { ...tree, home: opts.home ?? (raw["home"] as string | undefined) }, issues };
}

const zodIssues = (error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): ConfigIssue[] =>
  error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message }));

function loaded(config: Config, inputs: Inputs, issues?: ConfigIssue[]): LoadedConfig {
  return { config, paths: config.home ? paths(config.home) : inputs.p, location: inputs.location, ...(existsSync(inputs.location) ? { file: inputs.location } : {}), ...(issues ? { issues } : {}) };
}

/** Load and validate the configuration. Throws {@link ConfigError} naming every problem. */
export function loadConfig(opts: LoadOptions = {}): LoadedConfig {
  const inputs = readInputs(opts);
  const result = configSchema.safeParse(inputs.tree);
  const issues = [...inputs.issues, ...(result.success ? [] : zodIssues(result.error))];
  if (!result.success || issues.length > 0) throw new ConfigError(issues, inputs.location);
  return loaded(result.data, inputs);
}

/** Set or remove a setting on a private copy. A numeric path inside a list means an index. */
function editSetting(tree: Record<string, unknown> | unknown[], path: readonly string[], value: unknown): boolean {
  const [head, ...rest] = path;
  if (head === undefined || (value === undefined && !Object.hasOwn(tree, head))) return false;
  if (Array.isArray(tree)) {
    const index = Number(head);
    if (!Number.isInteger(index) || index < 0 || index >= tree.length) return false;
    if (rest.length === 0) {
      if (value === undefined) tree.splice(index, 1);
      else tree[index] = value;
      return true;
    }
    const child: unknown = tree[index];
    return (isPlainObject(child) || Array.isArray(child)) && editSetting(child, rest, value);
  }
  if (rest.length === 0) {
    if (value === undefined) delete tree[head];
    else tree[head] = value;
    return true;
  }
  const child = Object.hasOwn(tree, head) ? tree[head] : undefined;
  if (isPlainObject(child) || Array.isArray(child)) return editSetting(child, rest, value);
  if (value === undefined) return false;
  const section = {};
  tree[head] = section;
  return editSetting(section, rest, value);
}

/**
 * Like {@link loadConfig} but never throws for bad input: each invalid setting is reported in `issues` and
 * left out so its default applies, keeping every valid setting, so `setup` and `doctor` can run and repair it.
 * A required key that is missing drops the smallest enclosing section that makes the rest valid.
 */
export function loadConfigLenient(opts: LoadOptions = {}): LoadedConfig {
  const inputs = readInputs(opts);
  const issues = [...inputs.issues];
  let tree = inputs.tree;
  for (let round = 0; round < 50; round++) {
    const result = configSchema.safeParse(tree);
    if (result.success) return loaded(result.data, inputs, issues);
    // Only a repair needs a private copy, since overrides can share objects with the caller.
    if (round === 0) tree = structuredClone(tree);
    // Repair lists from the end so removing one entry never changes a later repair's index.
    // Ignore an invalid entry as a unit, but report every field at its original path to setup.
    const indexed = result.error.issues.filter((i) => i.path.some((key) => typeof key === "number"));
    const removed = new Set<string>();
    for (const issue of indexed.reverse()) {
      const path = issue.path.map(String);
      issues.push({ path, message: issue.message });
      const entry = path.slice(0, issue.path.findIndex((key) => typeof key === "number") + 1);
      const key = JSON.stringify(entry);
      if (!removed.has(key)) editSetting(tree, entry, undefined);
      removed.add(key);
    }
    const ordinary = result.error.issues.filter((i) => !i.path.some((key) => typeof key === "number"));
    for (const issue of zodIssues({ issues: ordinary })) {
      if (!issues.some((i) => !i.env && i.path.join(".") === issue.path.join("."))) issues.push(issue);
      for (let depth = issue.path.length; depth > 0; depth--) {
        if (editSetting(tree, issue.path.slice(0, depth), undefined)) break;
      }
    }
  }
  return loaded(configSchema.parse({}), inputs, issues);
}

/** The problems the schema finds in a raw config tree (empty when it is valid). */
function configIssues(raw: Record<string, unknown>): ConfigIssue[] {
  const result = configSchema.safeParse(raw);
  return result.success ? [] : zodIssues(result.error);
}

/**
 * Set (or with undefined, remove) one key in the config file, but only when the result is valid apart from
 * problems that were already there. The previous file is kept as <file>.bak, and the write is atomic.
 * Returns the problems the new value would cause, in which case nothing is written.
 */
export function saveConfigValue(file: string, path: readonly string[], value: unknown): ConfigIssue[] {
  const next = readRawConfig(file);
  const before = new Set(configIssues(next).map((i) => i.path.join(".")));
  if (!editSetting(next, path, value)) return value === undefined ? [] : [{ path: [...path], message: "setting does not exist" }];
  if (value !== undefined) {
    const rejected = configIssues(next).filter((i) => path.every((key, n) => i.path[n] === key) || !before.has(i.path.join(".")));
    if (rejected.length > 0) return rejected;
  }
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  writeFileAtomic(file, JSON.stringify(next, null, 2) + "\n");
  return [];
}

/** Save what a person typed for a key: as JSON when that is what it is (8787, true, ["a"]), else as text. */
export function saveConfigText(file: string, path: readonly string[], text: string): ConfigIssue[] {
  let typed: unknown;
  try {
    typed = JSON.parse(text);
  } catch {
    return saveConfigValue(file, path, text);
  }
  if (typeof typed === "string") return saveConfigValue(file, path, typed);
  const asTyped = saveConfigValue(file, path, typed);
  return asTyped.length === 0 || saveConfigValue(file, path, text).length === 0 ? [] : asTyped;
}

/** Move an unreadable config file aside (to <file>.bak) so the defaults apply. */
export function setConfigAside(file: string): void {
  if (existsSync(file)) renameSync(file, `${file}.bak`);
}

export function ensureDirs(p: Paths): void {
  for (const dir of [p.home, p.vaultDir, p.tasksDir, p.profilesDir, p.authDir, p.logsDir, p.runDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  for (const dir of [p.home, p.vaultDir, p.authDir]) chmodSync(dir, 0o700);
}

export function writeConfigFile(file: string, config: ConfigInput): void {
  writeFileAtomic(file, JSON.stringify(config, null, 2) + "\n");
}

/** Resolve a SecretRef (literal | {env} | {vault}) to a string. Vault refs need the vault. */
export async function resolveSecretRef(
  ref: string | { env: string } | { vault: string; field?: string } | undefined,
  vault?: { getField(id: string, field: string): Promise<string> },
): Promise<string | undefined> {
  if (ref === undefined) return undefined;
  if (typeof ref === "string") return ref;
  if ("env" in ref) return process.env[ref.env];
  if (!vault) throw new Error("vault reference used but vault is not available");
  return vault.getField(ref.vault, ref.field ?? "key");
}
