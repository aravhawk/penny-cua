import { errorMessage, PennyError } from "../util/errors.js";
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
  /** Browsers whose close failed (an error or no answer): the profile stays held until a retry confirms it. */
  private readonly unclosed = new Map<string, BrowserEnvironment>();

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
    await this.retryUnclosed(profile);
    const entry = this.parked.get(profile);
    if (!entry) return undefined;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    const sameMode = want?.headless === undefined || entry.env.headless === undefined || entry.env.headless === want.headless;
    if (want && entry.session === want.session && entry.taskId === want.taskId && sameMode) return entry.env;
    await this.close(profile, entry.env);
    await this.retryUnclosed(profile, false);
    return undefined;
  }

  /** The task whose browser is parked on `profile`, if any. */
  parkedTask(profile: string): string | undefined {
    return this.parked.get(profile)?.taskId;
  }

  /** Close every parked browser and wait for every close in progress (daemon shutdown). Failures are logged. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.parked.keys()].map((profile) => this.release(profile)));
    await Promise.all([...this.closing.values()]);
    for (const profile of [...this.unclosed.keys()]) await this.retryUnclosed(profile).catch((err: unknown) => this.logger.warn("browser still open at shutdown", { profile, error: errorMessage(err) }));
  }

  /**
   * A browser on `profile` whose close failed still holds the profile: try once more (when `retry`), and throw
   * when it is still not confirmed closed, so no task launches another Chromium on that profile.
   */
  private async retryUnclosed(profile: string, retry = true): Promise<void> {
    const env = this.unclosed.get(profile);
    if (!env) return;
    if (retry) {
      try {
        await env.cleanup();
        this.unclosed.delete(profile);
        return;
      } catch (err) {
        this.logger.warn("browser close retry failed", { profile, error: errorMessage(err) });
      }
    }
    throw new PennyError(`the browser profile "${profile}" is still held by a browser that could not be closed; stop it (penny-cua restart) and run the task again`, "browser_busy", 409);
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
      .then(
        () => undefined,
        (err: unknown) => {
          // Not confirmed closed: keep the profile held by this browser until a retry succeeds.
          this.unclosed.set(profile, env);
          this.logger.warn("browser cleanup failed", { profile, error: errorMessage(err) });
        },
      )
      .finally(() => {
        if (this.closing.get(profile) === done) this.closing.delete(profile);
      });
    this.closing.set(profile, done);
    return done;
  }
}

/** Query and fragment parameters that carry credentials (sign-in tokens, magic links, OAuth codes, signatures). */
const CREDENTIAL_PARAM = /token|code|key|secret|pass|pwd|auth|session|sid|sig|otp|magic|jwt|nonce|ticket|credential|login|state|hash|access|refresh/i;
/**
 * Words of sign-in, verification, reset and invite links. A path segment (of the path, or of a client-side route
 * in the fragment) containing one, alone or inside a compound such as `verify-email`, `password_reset`,
 * `acceptInvite` or `sign-in`, makes the URL a credential whatever its token looks like.
 */
const CREDENTIAL_WORDS = new Set([
  "verify", "verification", "confirm", "confirmation", "activate", "activation", "reset", "password", "passwd", "recover", "recovery",
  "invite", "invites", "invitation", "login", "logon", "signin", "signon", "magic", "magiclink", "token", "tokens", "auth", "authorize",
  "authorization", "oauth", "oauth2", "callback", "sso", "saml", "otp", "2fa", "mfa", "onetime", "unsubscribe", "session", "sessions",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Credential words distinctive enough to match anywhere inside a part, so compounds written without a separator
 * (`resetpassword`, `confirmemail`, `acceptinvite`, `emaillogin`, `VERIFYEMAIL`) are caught too. The short or
 * common ones in {@link CREDENTIAL_WORDS} (`auth`, `sso`, `session`, ...) match only as whole parts, so a page
 * such as `/blog/authors` is not mistaken for a sign-in route.
 */
const CREDENTIAL_STEMS = [
  "verif", "confirm", "activat", "reset", "password", "passwd", "recover", "invit", "login", "logon", "signin", "signon", "magic",
  "token", "oauth", "callback", "saml", "onetime", "unsubscribe",
];

/** True when a decoded path segment names a credential route (see {@link CREDENTIAL_WORDS} and {@link CREDENTIAL_STEMS}). */
function credentialSegment(segment: string): boolean {
  const parts = segment
    .split(/[-_.~:+\s]+|(?<=[a-z0-9])(?=[A-Z])/)
    .map((part) => part.toLowerCase())
    .filter(Boolean);
  if (parts.some((part, i) => CREDENTIAL_WORDS.has(part) || CREDENTIAL_WORDS.has(part + (parts[i + 1] ?? "")))) return true;
  const joined = parts.join("");
  return CREDENTIAL_STEMS.some((stem) => parts.some((part) => part.includes(stem)) || joined.includes(stem));
}

/** A path segment that looks like a token (a JWT, a signed key such as `MTI:1uB5Xx:...`, or a long opaque string) rather than a page name. */
function tokenLike(segment: string): boolean {
  if (/^eyJ[\w-]{4,}\.[\w-]{4,}/.test(segment)) return true;
  if (/^[\w-]+(?::[\w-]+){2,}$/.test(segment)) return true;
  return segment.length >= 32 && /^[\w\-.~%:]+$/.test(segment) && /\d/.test(segment) && /[a-z]/i.test(segment) && !UUID.test(segment);
}

/**
 * A word of a readable anchor (`reviews`, `Getting`, `FAQ`, `camelCaseHeading`): at most 24 letters, in one case or
 * in camel case whose words average three letters or more. Random letters (`AbCdEfGhIj...`) are not words.
 */
function wordLike(word: string): boolean {
  if (word.length > 24) return false;
  if (/^[a-z]+$/.test(word) || /^[A-Z]+$/.test(word)) return true;
  const uppers = word.replace(/[^A-Z]/g, "").length;
  return /^[A-Z]?[a-z]+(?:[A-Z][a-z]+)*$/.test(word) && word.length / Math.max(uppers, 1) >= 3;
}

/** A fragment that is a plain page anchor: readable words joined by - or _, at most a short trailing number. */
function plainAnchor(anchor: string): boolean {
  const match = /^([A-Za-z]+(?:[-_][A-Za-z]+)*)(?:[-_]?\d{1,4})?$/.exec(anchor);
  return match !== null && anchor.length <= 48 && (match[1] ?? "").split(/[-_]/).every(wordLike);
}

/**
 * A bare value that looks like a key, token or ID rather than a word, for fragments and query names and values:
 * a token-like value or UUID; a Base64 or Base64url string of 16+ characters (with `+` or a space it decoded to,
 * `/`, `-`, `_` and up to two `=` of padding) that mixes letters and digits, uses `+`, `/` or padding, or is not
 * made of readable words (random letters); or a comma-joined list with such a part (`#json=<id>,<key>`).
 */
function keyLike(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  if (tokenLike(value) || UUID.test(value)) return true;
  if (value.includes(",")) return value.split(",").some((part) => keyLike(part));
  const body = value.replace(/={1,2}$/, "");
  if (body.length < 16 || !/^[A-Za-z0-9+/ _-]+$/.test(body)) return false;
  if (/\d/.test(body) && /[A-Za-z]/.test(body)) return true;
  if (/[+/]/.test(body) || body.length !== value.length) return true;
  // A space (a decoded +) between readable words is a search phrase; between random letters it is a key.
  return !body.split(/[-_ ]+/).filter(Boolean).every(wordLike);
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
  // A fragment is either parameters (`#access_token=...`) or a client-side route (`#/verify/<id>?x=1`, `#!/...`).
  const fragment = parsed.hash.replace(/^#/, "");
  const routed = /^!?\//.test(fragment);
  const [fragmentPath = "", fragmentQuery = ""] = routed ? fragment.replace(/^!/, "").split(/\?(.*)/s) : ["", fragment];
  // A bare fragment that is not a route is either a page anchor (`#reviews`, `#section-2`) or a value of its own,
  // such as a share link's decryption key, Base64 padding (`=`, `==`) included: keep only a plain anchor.
  if (!routed && fragment && (!fragment.includes("=") || /^[^=&]+={1,2}$/.test(fragment))) {
    const anchor = decode(fragment);
    if (anchor === undefined || !plainAnchor(anchor) || credentialSegment(anchor) || redact(anchor) !== anchor) return undefined;
  }
  for (const params of [parsed.searchParams, new URLSearchParams(fragmentQuery)]) {
    for (const [name, value] of params) {
      // A parameter with no value can be a bare value itself (`?<key>`, `#<key>&x=1`): judge its name as a value too.
      if (keyLike(name) || name.includes("@")) return undefined;
      if (CREDENTIAL_PARAM.test(name) || keyLike(value) || value.includes("@") || redact(value) !== value || redact(name) !== name) return undefined;
    }
  }
  for (const raw of [...parsed.pathname.split("/"), ...fragmentPath.split("/")]) {
    const segment = decode(raw);
    // A matrix parameter (`;jsessionid=...`) is a credential carrier like a query parameter: drop the URL.
    if (segment === undefined || segment.includes(";") || raw.includes(";") || credentialSegment(segment) || tokenLike(raw) || tokenLike(segment) || redact(segment) !== segment || segment.includes("@")) return undefined;
  }
  return trimmed;
}
