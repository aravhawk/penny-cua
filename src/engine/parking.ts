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
  /** Browsers being closed, per profile: the profile is not free until Chromium has let go of it. */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(
    private readonly ttlMs: number,
    private readonly logger: Logger,
  ) {}

  /** Park `env` under `profile` instead of closing it. Closes it right away when parking is off or the environment cannot be handed over. */
  async park(profile: string, entry: { taskId: string; session: string; env: BrowserEnvironment }): Promise<void> {
    await this.release(profile);
    if (this.ttlMs <= 0 || !entry.env.detach) {
      await this.close(profile, entry.env);
      return;
    }
    const timer = setTimeout(() => {
      if (this.parked.get(profile)?.env !== entry.env) return;
      this.parked.delete(profile);
      void this.close(profile, entry.env);
    }, Math.min(this.ttlMs, 2_147_000_000));
    timer.unref();
    this.parked.set(profile, { ...entry, timer });
  }

  /**
   * Free `profile` for a task about to launch its browser. When `want` names the parked browser exactly (same
   * session, and last run by the task being continued), that browser is handed over: it stays open and its
   * environment is returned, for the caller to `detach()` once its own environment is up, or to `cleanup()`
   * if the launch fails. Any other parked browser on the profile is closed and undefined is returned. Either
   * way it returns only once no browser on the profile is still closing.
   */
  async take(profile: string, want?: { session: string; taskId: string; headless?: boolean }): Promise<BrowserEnvironment | undefined> {
    await this.settled(profile);
    const entry = this.parked.get(profile);
    if (!entry) return undefined;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    const sameMode = want?.headless === undefined || entry.env.headless === undefined || entry.env.headless === want.headless;
    if (want && entry.session === want.session && entry.taskId === want.taskId && sameMode) return entry.env;
    await this.close(profile, entry.env);
    return undefined;
  }

  /** The task whose browser is parked on `profile`, if any. */
  parkedTask(profile: string): string | undefined {
    return this.parked.get(profile)?.taskId;
  }

  /** Close every parked browser and wait for every close in progress (daemon shutdown). */
  async closeAll(): Promise<void> {
    await Promise.all([...this.parked.keys()].map((profile) => this.release(profile)));
    await Promise.all([...this.closing.values()]);
  }

  private async release(profile: string): Promise<void> {
    await this.settled(profile);
    const entry = this.parked.get(profile);
    if (!entry) return;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    await this.close(profile, entry.env);
  }

  private async settled(profile: string): Promise<void> {
    for (let pending = this.closing.get(profile); pending; pending = this.closing.get(profile)) await pending;
  }

  private close(profile: string, env: BrowserEnvironment): Promise<void> {
    const previous = this.closing.get(profile) ?? Promise.resolve();
    const done: Promise<void> = previous
      .then(() => env.cleanup())
      .catch((err: unknown) => this.logger.warn("browser cleanup failed", { error: errorMessage(err) }))
      .finally(() => {
        if (this.closing.get(profile) === done) this.closing.delete(profile);
      });
    this.closing.set(profile, done);
    return done;
  }
}

/** Query and fragment parameters that carry credentials (sign-in tokens, magic links, OAuth codes, signatures). */
const CREDENTIAL_PARAM = /token|code|key|secret|pass|pwd|auth|session|sid|sig|otp|magic|jwt|nonce|ticket|credential|login|state|hash|access|refresh/i;
/** Path words of sign-in, verification and reset links: such a URL is a credential whatever its token looks like. */
const CREDENTIAL_ROUTE = /^(?:magic|magic-?link|verify|verification|confirm|confirmation|activate|activation|reset|reset-?password|password|recover|recovery|sign-?in|log-?in|auth|authorize|oauth2?|callback|sso|saml|token|tokens|invite|invitation|otp|2fa|mfa|one-?time|unsubscribe|session|sessions)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A path segment that looks like a token (a JWT, or a long opaque string) rather than a page name. */
function tokenLike(segment: string): boolean {
  if (/^eyJ[\w-]{4,}\.[\w-]{4,}/.test(segment)) return true;
  return segment.length >= 32 && /^[\w\-.~%]+$/.test(segment) && /\d/.test(segment) && /[a-z]/i.test(segment) && !UUID.test(segment);
}

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

/**
 * The URL to keep for reopening in a continuation, or undefined when it must not be stored. It is dropped when
 * it, or any decoded part of it, contains a registered secret (`redact` changes it); when it is a sign-in,
 * verification, reset or callback link (by its path, whatever its token looks like); when it carries user info,
 * credential-like parameter names, token-like or ID-like parameter values, or an email address; or when it is
 * not a plain http(s) page. Anything ambiguous is dropped: the cost is only that a continuation starts from the
 * site instead of that page.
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
  const decodedWhole = decode(trimmed);
  if (decodedWhole === undefined || redact(decodedWhole) !== decodedWhole || decodedWhole.includes("@")) return undefined;
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  for (const params of [parsed.searchParams, hashParams]) {
    for (const [name, value] of params) {
      if (CREDENTIAL_PARAM.test(name) || tokenLike(value) || UUID.test(value) || value.includes("@") || redact(value) !== value || redact(name) !== name) return undefined;
    }
  }
  for (const raw of parsed.pathname.split("/")) {
    const segment = decode(raw);
    if (segment === undefined || CREDENTIAL_ROUTE.test(segment) || tokenLike(raw) || redact(segment) !== segment || segment.includes("@")) return undefined;
  }
  return trimmed;
}
