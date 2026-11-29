import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function loadConfig(opts: { file?: string; home?: string; overrides?: ConfigInput } = {}): LoadedConfig {
  const home = pennyHome(opts.home);
  const p = paths(home);
  const file = opts.file ?? process.env["PENNY_CUA_CONFIG"] ?? p.config;
  let raw: Record<string, unknown> = {};
  let used: string | undefined;
  if (existsSync(file)) {
    raw = parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>;
    used = file;
  }
  const fromEnv = HEADLESS_ENV[process.env["PENNY_CUA_HEADLESS"]?.toLowerCase() ?? ""];
  const merged = mergeConfig(fromEnv === undefined ? raw : mergeConfig(raw, { browser: { headless: fromEnv } }), (opts.overrides ?? {}) as Record<string, unknown>);
  const parsed = configSchema.parse({ ...merged, home: opts.home ?? (raw["home"] as string | undefined) });
  const finalPaths = parsed.home ? paths(parsed.home) : p;
  return { config: parsed, paths: finalPaths, file: used };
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
