import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../util/fs.js";
import { configSchema, type Config, type ConfigInput } from "./schema.js";
import { paths, pennyHome, type Paths } from "./paths.js";

/** One thing wrong with the config file: where, and what. An empty path means the whole file. */
export interface ConfigIssue {
  path: string[];
  message: string;
}

export interface LoadedConfig {
  config: Config;
  paths: Paths;
  /** Config file path actually read (if any). */
  file?: string;
  /** Present only from {@link loadConfigLenient}: the keys that were ignored because they are invalid. */
  issues?: ConfigIssue[];
}

export const formatIssue = (issue: ConfigIssue): string => `${issue.path.join(".") || "(file)"}: ${issue.message}`;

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

/** The config file exactly as written (comments stripped), or an empty object when there is none. */
export function readRawConfig(file: string): Record<string, unknown> {
  return existsSync(file) ? (parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
}

function configLocation(opts: { file?: string; home?: string }): { p: Paths; file: string } {
  const p = paths(pennyHome(opts.home));
  return { p, file: opts.file ?? process.env["PENNY_CUA_CONFIG"] ?? p.config };
}

function withEnvAndOverrides(raw: Record<string, unknown>, overrides?: ConfigInput): Record<string, unknown> {
  const fromEnv = HEADLESS_ENV[process.env["PENNY_CUA_HEADLESS"]?.toLowerCase() ?? ""];
  return mergeConfig(fromEnv === undefined ? raw : mergeConfig(raw, { browser: { headless: fromEnv } }), (overrides ?? {}) as Record<string, unknown>);
}

export function loadConfig(opts: { file?: string; home?: string; overrides?: ConfigInput } = {}): LoadedConfig {
  const { p, file } = configLocation(opts);
  const raw = readRawConfig(file);
  const parsed = configSchema.parse({ ...withEnvAndOverrides(raw, opts.overrides), home: opts.home ?? (raw["home"] as string | undefined) });
  return { config: parsed, paths: parsed.home ? paths(parsed.home) : p, ...(existsSync(file) ? { file } : {}) };
}

function removeKey(tree: Record<string, unknown>, path: readonly (string | number)[]): void {
  let node: unknown = tree;
  for (const key of path.slice(0, -1)) node = (node as Record<string | number, unknown> | undefined)?.[key];
  if (typeof node === "object" && node !== null) delete (node as Record<string | number, unknown>)[path[path.length - 1] as string | number];
}

/**
 * Like {@link loadConfig} but never throws for a bad file: an unreadable file or invalid keys are
 * reported in `issues` and replaced by defaults, so `setup` and `doctor` can still run and repair them.
 */
export function loadConfigLenient(opts: { file?: string; home?: string; overrides?: ConfigInput } = {}): LoadedConfig {
  const { p, file } = configLocation(opts);
  const issues: ConfigIssue[] = [];
  let raw: Record<string, unknown> = {};
  try {
    raw = readRawConfig(file);
  } catch (err) {
    issues.push({ path: [], message: `not valid JSON (${err instanceof Error ? err.message : String(err)})` });
  }
  const tree = structuredClone(withEnvAndOverrides(raw, opts.overrides));
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = configSchema.safeParse({ ...tree, home: opts.home ?? (raw["home"] as string | undefined) });
    if (result.success) return { config: result.data, paths: result.data.home ? paths(result.data.home) : p, ...(existsSync(file) ? { file } : {}), issues };
    for (const issue of result.error.issues) {
      const path = issue.path.map(String);
      if (!issues.some((i) => i.path.join(".") === path.join("."))) issues.push({ path, message: issue.message });
      removeKey(tree, issue.path.length > 0 ? issue.path.map((key) => (typeof key === "symbol" ? String(key) : key)) : ["home"]);
    }
  }
  return { config: configSchema.parse({}), paths: p, issues };
}

/** The issues the schema finds in a raw config tree (empty when it is valid). */
export function configIssues(raw: Record<string, unknown>): ConfigIssue[] {
  const result = configSchema.safeParse(raw);
  return result.success ? [] : result.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message }));
}

/**
 * Set (or with undefined, remove) one key in the config file, but only when the result is valid
 * apart from problems that were already there. The previous file is kept as <file>.bak, and the write is atomic.
 * Returns the problems the new value would cause, in which case nothing is written.
 */
export function saveConfigValue(file: string, path: readonly string[], value: unknown): ConfigIssue[] {
  const raw = structuredClone(readRawConfig(file));
  const before = new Set(configIssues(raw).map((i) => i.path.join(".")));
  if (value === undefined) removeKey(raw, path);
  else {
    let node = raw;
    for (const key of path.slice(0, -1)) node = (isPlainObject(node[key]) ? node[key] : (node[key] = {})) as Record<string, unknown>;
    node[path[path.length - 1] as string] = value;
  }
  const target = path.join(".");
  const rejected = configIssues(raw).filter((i) => i.path.join(".").startsWith(target) || !before.has(i.path.join(".")));
  if (value !== undefined && rejected.length > 0) return rejected;
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + "\n");
  return [];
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
