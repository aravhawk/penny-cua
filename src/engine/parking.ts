import { errorMessage } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import type { BrowserEnvironment } from "./deps.js";

interface Parked {
  /** The task that last ran in this browser: its page is what the browser shows. */
  taskId: string;
  session: string;
  env: BrowserEnvironment;
  timer: NodeJS.Timeout | undefined;
}

/**
 * Keeps a finished task's browser open for a while, so a task that continues it (`resumeFrom`) finds the same
 * tab, URL and page state instead of a fresh about:blank.
 *
 * Ownership is per profile, because a Chromium profile can only be open in one browser at a time: the engine
 * never runs two tasks on one profile at once, and at most one browser is parked per profile. A new task on
 * the profile either takes the parked browser over (it continues the task that browser last ran) or closes it
 * before launching its own.
 */
export class BrowserParking {
  private readonly parked = new Map<string, Parked>();

  constructor(
    private readonly ttlMs: number,
    private readonly logger: Logger,
  ) {}

  /** Park `env` under `profile` instead of closing it. Closes it right away when parking is off or the environment cannot be handed over. */
  async park(profile: string, entry: { taskId: string; session: string; env: BrowserEnvironment }): Promise<void> {
    await this.release(profile);
    if (this.ttlMs <= 0 || !entry.env.detach) {
      await this.close(entry.env);
      return;
    }
    const timer = setTimeout(() => {
      if (this.parked.get(profile)?.env !== entry.env) return;
      this.parked.delete(profile);
      void this.close(entry.env);
    }, Math.min(this.ttlMs, 2_147_000_000));
    timer.unref();
    this.parked.set(profile, { ...entry, timer });
  }

  /**
   * Free `profile` for a task about to launch its browser. When `want` names the parked browser exactly (same
   * session, and last run by the task being continued), that browser is handed over: it stays open and its
   * environment is returned, for the caller to `detach()` once its own environment is up, or to `cleanup()`
   * if the launch fails. Any other parked browser on the profile is closed and undefined is returned.
   */
  async take(profile: string, want?: { session: string; taskId: string }): Promise<BrowserEnvironment | undefined> {
    const entry = this.parked.get(profile);
    if (!entry) return undefined;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    if (want && entry.session === want.session && entry.taskId === want.taskId) return entry.env;
    await this.close(entry.env);
    return undefined;
  }

  /** The task whose browser is parked on `profile`, if any. */
  parkedTask(profile: string): string | undefined {
    return this.parked.get(profile)?.taskId;
  }

  /** Close every parked browser (daemon shutdown). */
  async closeAll(): Promise<void> {
    const all = [...this.parked.keys()];
    await Promise.all(all.map((profile) => this.release(profile)));
  }

  private async release(profile: string): Promise<void> {
    const entry = this.parked.get(profile);
    if (!entry) return;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    await this.close(entry.env);
  }

  private async close(env: BrowserEnvironment): Promise<void> {
    await env.cleanup().catch((err: unknown) => this.logger.warn("browser cleanup failed", { error: errorMessage(err) }));
  }
}

/** Query and fragment parameters that carry credentials (sign-in tokens, magic links, OAuth codes, signatures). */
const CREDENTIAL_PARAM = /token|code|key|secret|pass|pwd|auth|session|sid|sig|otp|magic|jwt|nonce|ticket|credential|login|state|hash|access|refresh/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A path segment that looks like a token (a JWT, or a long opaque string) rather than a page name. */
function tokenLike(segment: string): boolean {
  if (/^eyJ[\w-]{4,}\.[\w-]{4,}/.test(segment)) return true;
  return segment.length >= 32 && /^[\w\-.~%]+$/.test(segment) && /\d/.test(segment) && /[a-z]/i.test(segment) && !UUID.test(segment);
}

/**
 * The URL to keep for reopening in a continuation, or undefined when it must not be stored: it contains a
 * registered secret (`redact` changes it), carries credentials (user info, token-like parameters or path
 * segments such as magic links and OAuth callbacks), or is not a plain http(s) page.
 */
export function resumableUrl(url: string, redact: (text: string) => string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed || redact(trimmed) !== trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  for (const params of [parsed.searchParams, hashParams]) {
    for (const [name, value] of params) {
      if (CREDENTIAL_PARAM.test(name) || tokenLike(value)) return undefined;
    }
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return undefined;
  }
  if (redact(decoded) !== decoded || parsed.pathname.split("/").some(tokenLike)) return undefined;
  return trimmed;
}
