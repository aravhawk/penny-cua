import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configSchema, type Config, type ConfigInput } from "./schema.js";
import { paths, pennyHome, type Paths } from "./paths.js";

export interface LoadedConfig {
  config: Config;
  paths: Paths;
  /** Config file path actually read (if any). */
  file?: string;
}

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

/** One thing wrong with the configuration, and where it came from. */
export interface ConfigProblem {
  /** Config key as path segments; ["(file)"] for an unreadable file and ["PENNY_CUA_HEADLESS"] for that variable. */
  path: string[];
  message: string;
  source: "file" | "env";
}

export const problemLabel = (problem: ConfigProblem): string => problem.path.join(".") || "(root)";

interface Inputs {
  home: string;
  p: Paths;
  file: string;
  used?: string;
  raw: Record<string, unknown>;
  headless?: boolean | "auto";
  problems: ConfigProblem[];
}

function readInputs(opts: { file?: string; home?: string; requireFile?: boolean }, lenient: boolean): Inputs {
  const home = pennyHome(opts.home);
  const p = paths(home);
  const explicit = opts.file ?? process.env["PENNY_CUA_CONFIG"];
  const file = explicit ?? p.config;
  const problems: ConfigProblem[] = [];
  const fileProblem = (message: string): void => {
    if (!lenient) throw new Error(message);
    problems.push({ path: ["(file)"], message, source: "file" });
  };

  let raw: Record<string, unknown> = {};
  let used: string | undefined;
  if (existsSync(file)) {
    used = file;
    try {
      const parsed = parseJsonc(readFileSync(file, "utf8"));
      if (!isPlainObject(parsed)) throw new Error("the top level must be an object");
      raw = parsed;
    } catch (err) {
      fileProblem(`${file} cannot be read: ${(err as Error).message}`);
    }
  } else if (explicit && opts.requireFile) fileProblem(`config file ${file} does not exist`);

  let headless: boolean | "auto" | undefined;
  const envValue = process.env["PENNY_CUA_HEADLESS"];
  if (envValue) {
    headless = HEADLESS_ENV[envValue.toLowerCase()];
    if (headless === undefined) {
      const message = `PENNY_CUA_HEADLESS must be 1, true, 0, false or auto (got "${envValue}")`;
      if (!lenient) throw new Error(message);
      problems.push({ path: ["PENNY_CUA_HEADLESS"], message, source: "env" });
    }
  }
  return { home, p, file, used, raw, headless, problems };
}

const withHeadless = (raw: Record<string, unknown>, headless: boolean | "auto" | undefined): Record<string, unknown> =>
  headless === undefined ? raw : mergeConfig(raw, { browser: { headless } });

/** requireFile: a file named with --config or PENNY_CUA_CONFIG must exist instead of silently falling back to defaults. */
export function loadConfig(opts: { file?: string; home?: string; overrides?: ConfigInput; requireFile?: boolean } = {}): LoadedConfig {
  const { p, raw, used, headless } = readInputs(opts, false);
  const merged = mergeConfig(withHeadless(raw, headless), (opts.overrides ?? {}) as Record<string, unknown>);
  const parsed = configSchema.parse({ ...merged, home: opts.home ?? (raw["home"] as string | undefined) });
  return { config: parsed, paths: parsed.home ? paths(parsed.home) : p, file: used };
}

/** A copy of the config with the value at path removed (or set), so a bad key falls back to its default. */
function withPath(value: Record<string, unknown>, path: string[], next: unknown | undefined): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const out: Record<string, unknown> = { ...value };
  if (rest.length === 0) {
    if (next === undefined) delete out[head];
    else out[head] = next;
    return out;
  }
  const child = out[head];
  if (isPlainObject(child)) out[head] = withPath(child, rest, next);
  else if (next !== undefined) out[head] = withPath({}, rest, next);
  return out;
}

const valueAt = (value: unknown, path: string[]): unknown =>
  path.reduce<unknown>((current, key) => (isPlainObject(current) ? current[key] : undefined), value);

/**
 * Same as loadConfig, but never throws: each bad setting is reported and replaced by its default, so setup and
 * doctor can still run and offer to fix it.
 */
export function loadConfigLenient(opts: { file?: string; home?: string; requireFile?: boolean } = {}): { loaded: LoadedConfig; problems: ConfigProblem[] } {
  const { p, raw, used, headless, problems } = readInputs(opts, true);
  let candidate = withHeadless(raw, headless);
  for (let round = 0; round < 50; round += 1) {
    const result = configSchema.safeParse({ ...candidate, home: opts.home ?? (raw["home"] as string | undefined) });
    if (result.success) return { loaded: { config: result.data, paths: result.data.home ? paths(result.data.home) : p, file: used }, problems };
    for (const issue of result.error.issues) {
      const path = issue.path.map(String);
      problems.push({ path: path.length ? path : ["(root)"], message: issue.message, source: "file" });
      const trimmed = withPath(candidate, path, undefined);
      candidate = JSON.stringify(trimmed) === JSON.stringify(candidate) ? withPath(candidate, path.slice(0, 1), undefined) : trimmed;
    }
  }
  return { loaded: { config: configSchema.parse({}), paths: p, file: used }, problems };
}

/** Checks a typed answer for one key. On success returns the value to store (JSON when it parses, else the text). */
export function checkConfigValue(file: string, path: string[], answer: string): { ok: true; value: unknown } | { ok: false; message: string } {
  let typed: unknown = answer.trim();
  try {
    typed = JSON.parse(answer);
  } catch {
    /* plain text such as a hostname */
  }
  let raw: Record<string, unknown> = {};
  try {
    raw = readRawConfig(file);
  } catch {
    /* an unreadable file is replaced by the fix */
  }
  const result = configSchema.safeParse(withPath(raw, path, typed));
  const issue = result.success ? undefined : result.error.issues.find((i) => i.path.map(String).join(".") === path.join("."));
  if (issue) return { ok: false, message: issue.message };
  return { ok: true, value: result.success ? valueAt(result.data, path) ?? typed : typed };
}

const backedUp = new Set<string>();

/** Writes one key (or removes it with undefined), keeping a one-time copy of the original as <file>.bak. */
export function storeConfigValue(file: string, path: string[], value: unknown | undefined): void {
  if (!backedUp.has(file) && existsSync(file)) {
    copyFileSync(file, `${file}.bak`);
    backedUp.add(file);
  }
  let raw: Record<string, unknown> = {};
  try {
    raw = readRawConfig(file);
  } catch {
    /* unreadable: start over from this key */
  }
  writeConfigFile(file, withPath(raw, path, value) as ConfigInput);
}

/** Moves an unreadable config aside so the defaults can be used. */
export function setConfigAside(file: string): string {
  const aside = `${file}.bak`;
  renameSync(file, aside);
  return aside;
}

export function ensureDirs(p: Paths): void {
  for (const dir of [p.home, p.vaultDir, p.tasksDir, p.profilesDir, p.authDir, p.logsDir, p.runDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  for (const dir of [p.home, p.vaultDir, p.authDir]) chmodSync(dir, 0o700);
}

export function writeConfigFile(file: string, config: ConfigInput): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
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
