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
 * A word of a readable anchor or slug (`reviews`, `Getting`, `FAQ`, `camelCaseHeading`, `iPhone`): at most 24
 * letters, all one case or camel case whose humps after the first have three letters or more, and no run of six
 * consonants. Random letters (`AbCdEf...`, `jSyrQwZwjyLixz...`, `qwzrtkpd...`) are not words.
 */
function wordLike(word: string): boolean {
  if (word.length > 24) return false;
  const humps = word.split(/(?=[A-Z][a-z])/);
  const shaped = /^[a-z]+$/.test(word) || /^[A-Z]+$/.test(word) || (/^[A-Za-z][a-z]*(?:[A-Z][a-z]+)*$/.test(word) && humps.slice(1).every((hump) => hump.length >= 3));
  if (!shaped) return false;
  // Words rarely run six consonants together (`strengths` has five); random letters usually do.
  if (!humps.every((hump) => !/[^aeiouy]{6,}/i.test(hump))) return false;
  if (word.length < 16) return true;
  // A long run of letters with no separator is a key more often than a word: a long word needs the vowels of
  // one (`internationalization`), and long camel case needs every hump, the first included, to be a word.
  if (/^[a-z]+$/.test(word) || /^[A-Z]+$/.test(word)) return word.replace(/[^aeiouy]/gi, "").length / word.length >= 0.3;
  return humps.every((hump) => hump.length >= 3);
}

/** Readable text: words (see {@link wordLike}) and short numbers, joined by `-`, `_` or spaces (`2024-year-in-review`). */
function readable(text: string): boolean {
  const parts = text.split(/[-_ .]+/).filter(Boolean);
  return parts.length > 0 && parts.every((part) => wordLike(part) || /^\d{1,6}$/.test(part));
}

/** A fragment that is a plain page anchor: readable words joined by - or _, at most a short trailing number. */
function plainAnchor(anchor: string): boolean {
  const match = /^([A-Za-z]+(?:[-_][A-Za-z]+)*)(?:[-_]?\d{1,4})?$/.exec(anchor);
  return match !== null && anchor.length <= 48 && (match[1] ?? "").split(/[-_]/).every(wordLike);
}

/**
 * A value that looks like a key, token or ID rather than readable text, for path and route segments and query and
 * fragment names and values: a token-like value or UUID; anything with Base64 padding (`=`, `==`) or Base64
 * symbols (`+`, `/`) around 8+ characters; a comma-joined list with such a part (`#json=<id>,<key>`); or 16+
 * characters that are not readable words and short numbers (random letters, letters mixed with digits).
 */
function keyLike(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  if (tokenLike(value) || UUID.test(value)) return true;
  if (value.includes(",")) return value.split(",").some((part) => keyLike(part));
  const body = value.replace(/={1,2}$/, "");
  if (body.length >= 8 && (body !== value || /[+/]/.test(body))) return true;
  if (tokenLike(body)) return true;
  if (body.length < 16) return false;
  return !readable(body);
}

/** Characters a parameter name or value in a fragment may hold; anything else (`|`, `?`, `;`, quotes) fails closed. */
const FRAGMENT_VALUE = /^[A-Za-z0-9 _.~:+/,-]*$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/;

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

/** Path words that put the next segments' bearer id or key in the URL (`/share/<id>`, `#/s/<key>`). */
/** Share words that may appear inside a compound segment (`share-link`, `shared_links`, `publicLink`), plural or not. */
const SHARE_PARTS = new Set(["share", "shared", "sharing", "link", "shortlink", "sharelink", "publiclink", "publicdashboard"]);
/** Short share words that count only as a whole segment (`/s/<id>`, `/l/<id>`). */
const SHARE_WHOLE = new Set(["s", "l"]);
/** Words that make a share route when they follow a `public` segment (`/public/dashboard/<id>`); `/public/records/<id>` is not one. */
const PUBLIC_SHARE = new Set(["dashboard", "link", "share", "shared", "embed", "embedded", "question", "card"]);
/** Words that make a share route when a `public` segment follows them (`/embedded/public/<id>`). */
const EMBED_WORDS = new Set(["embed", "embedded"]);

/** Decode a path segment. Unlike a query, a path keeps `+` as `+`, so a Base64 key's `+` is not read as a space. */
function decodePath(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** A segment's words, lowercased and without a plural `s` (`public-dashboards` -> `public`, `dashboard`). */
function segmentWords(raw: string): string[] {
  return (decodePath(raw) ?? "")
    .split(/[-_.~]+|(?<=[a-z0-9])(?=[A-Z])/)
    .map((part) => part.toLowerCase().replace(/s$/, ""))
    .filter(Boolean);
}

/** True when a path segment names a share route (see {@link SHARE_PARTS} and {@link SHARE_WHOLE}). */
function shareWord(raw: string): boolean {
  const parts = segmentWords(raw);
  return SHARE_WHOLE.has((decodePath(raw) ?? "").toLowerCase()) || SHARE_PARTS.has(parts.join("")) || parts.some((part) => SHARE_PARTS.has(part));
}

/** Index of the segment that starts a share route (its items follow it), or -1: a share word, or `public` + `dashboard`. */
function shareIndex(segments: readonly string[]): number {
  // The next segment that says something; an empty one (`/public//dashboard/<id>`) does not separate words.
  const next = (i: number): number => {
    for (let j = i + 1; j < segments.length; j++) if ((decodePath(segments[j] ?? "") ?? "") !== "") return j;
    return -1;
  };
  for (let i = 0; i < segments.length; i++) {
    const raw = segments[i] ?? "";
    if (shareWord(raw)) return i;
    const word = (decodePath(raw) ?? "").toLowerCase();
    const j = next(i);
    if (j < 0) continue;
    const following = segmentWords(segments[j] ?? "").join("");
    // `public` then a share word (`/public/dashboard/<id>`, `/public/question/<id>`), or an embed word then
    // `public` (`/embedded/public/<id>`): either way the items follow the second word.
    if (word === "public" && PUBLIC_SHARE.has(following)) return j;
    if (EMBED_WORDS.has(word) && following === "public") return j;
  }
  return -1;
}

/** A segment after a share word: readable words only, never a UUID, so a key, a bearer id or a slashed Base64 piece is not. */
function sharedItemOk(raw: string): boolean {
  const segment = decodePath(raw);
  return segment !== undefined && !segment.includes("+") && !UUID.test(segment) && readable(segment);
}

/**
 * True when adjacent unreadable segments (not UUIDs, not numbers) add up to a key that its own `/` split: an
 * unpadded Base64 key with `/` (`ldtVC1X/fzjgdcDupYPzJA`) is two short pieces, neither key-like alone.
 */
function slashedKey(segments: readonly string[]): boolean {
  // A run starts at an unreadable segment and goes on through more of them, through empty segments (a key's
  // "//"), short pieces of three characters or fewer (a key's "/P/" or "/qv/") and random-looking camel case;
  // a readable segment otherwise, or a UUID, ends it. The run is judged with its slashes, as the key it was before the path split it.
  let run: string[] = [];
  let unreadable = 0;
  const check = (): boolean => {
    while (run.length > 0 && (run[run.length - 1] ?? "").length <= 3 && !unreadableAt(run[run.length - 1] ?? "")) run.pop();
    const joined = run.join("/");
    return unreadable > 0 && run.length >= 2 && joined.length >= 16 && keyLike(joined);
  };
  for (const raw of segments) {
    const segment = decodePath(raw) ?? "";
    if (unreadableAt(segment)) {
      run.push(segment);
      unreadable += 1;
      continue;
    }
    // Short pieces, and random-looking camel case (`qSbc`, `rGqxtg`: random letters can read as words), continue a
    // run an unreadable segment started.
    if (run.length > 0 && !UUID.test(segment) && (segment.length <= 3 || randomCamel(segment))) {
      run.push(segment);
      continue;
    }
    if (check()) return true;
    run = [];
    unreadable = 0;
  }
  return check();
}

/** Camel case with a part that has no vowel (`qSbc`, `rGqxtg`), as random letters have and words (`myAccount`) do not. */
function randomCamel(segment: string): boolean {
  return /.[A-Z]/.test(segment) && segment.split(/(?=[A-Z])/).some((part) => !/[aeiouy]/i.test(part));
}

/** A segment that is neither readable words nor a UUID nor short (three characters or fewer). */
function unreadableAt(segment: string): boolean {
  return segment.length > 3 && !UUID.test(segment) && !readable(segment);
}

/**
 * A path (the URL's, or a client-side route's) that may be stored. It is judged whole before its segments, since
 * a Base64 key's own `/` would otherwise split it into harmless-looking pieces:
 * - any segment ending in Base64 padding (`=`, `==`, `%3D`) drops it;
 * - a segment with a `+` must be readable words around it (`red+shoes`, `c++`), not Base64 pieces (`jB+KzZ`);
 * - on a share route (see {@link shareWord}), every segment after the share word is the shared item's key or
 *   bearer id and must be readable words, so a UUID there is a bearer id, not a record. `inShare` says the
 *   enclosing URL path was already a share route (`/share/#/<id>`): then every segment of this one counts.
 * Then every segment must pass {@link segmentOk}.
 */
function pathOk(path: string, redact: (text: string) => string, inShare = false, prefix: readonly string[] = []): boolean {
  if (/(?:=|%3D)(?:\/|$)/i.test(path)) return false;
  const segments = path.split("/");
  for (const raw of segments) {
    const segment = decodePath(raw);
    if (segment === undefined) return false;
    if (segment.includes("+") && !segment.split("+").filter(Boolean).every((piece) => readable(piece))) return false;
  }
  if (slashedKey(segments)) return false;
  const whole = decodePath(path);
  if (whole === undefined || redact(whole) !== whole) return false;
  // `prefix` is the enclosing URL path for a hash route, so `/public/#/dashboard/<id>` reads as one route.
  const found = inShare ? -1 : shareIndex([...prefix, ...segments]);
  const share = found - prefix.length;
  if (inShare || share >= 0) {
    const rest = segments.slice(share + 1).filter(Boolean);
    if (!rest.every(sharedItemOk)) return false;
  }
  return segments.every((raw) => segmentOk(raw, redact));
}

/** True when the URL path is a share route, so a hash route under it carries the shared item (`/share/#/<id>`). */
function sharePath(path: string): boolean {
  return shareIndex(path.split("/")) >= 0;
}

/** A path or client-side route segment that may be stored: readable or a short id, never a key, credential route or secret. */
function segmentOk(raw: string, redact: (text: string) => string): boolean {
  // Path decoding: a literal `+` stays `+`, so a registered value with a `+` is still recognised.
  const segment = decodePath(raw);
  if (segment === undefined) return false;
  if (!segment) return true;
  // A matrix parameter (`;jsessionid=...`) is a credential carrier like a query parameter: drop the URL.
  if (segment.includes(";") || raw.includes(";") || segment.includes("@")) return false;
  if (credentialSegment(segment) || redact(segment) !== segment) return false;
  // `+` between readable words (`red+shoes`, already checked by pathOk) separates them; anywhere else it is Base64.
  const words = segment.includes("+") && segment.split("+").filter(Boolean).every((piece) => readable(piece)) ? segment.replace(/\+/g, " ") : segment;
  if (credentialSegment(words)) return false;
  // A UUID names a record (`/orders/<uuid>`); anything else key-like, padded or not, is a credential.
  return UUID.test(segment) || (!tokenLike(raw) && !keyLike(words));
}

/** Query or fragment parameters that may be stored. `strict` (fragments) also limits names and values to plain characters. */
function paramsOk(params: URLSearchParams, redact: (text: string) => string, strict: boolean): boolean {
  for (const [name, value] of params) {
    if (strict && (!PARAM_NAME.test(name) || !FRAGMENT_VALUE.test(value))) return false;
    // A parameter with no value can be a bare value itself (`?<key>`, `#<key>&x=1`): judge its name as a value too.
    if (keyLike(name) || name.includes("@") || redact(name) !== name) return false;
    if (CREDENTIAL_PARAM.test(name) || keyLike(value) || value.includes("@") || redact(value) !== value) return false;
  }
  return true;
}

/**
 * A fragment that may be stored: empty; a plain anchor (`#reviews`); a client-side route whose segments are all
 * route-like (`#/cart/items`, `#!/view`), with an optional query of plain parameters; or plain parameters
 * (`#tab=reviews`). Everything else, a `/`-prefixed key included, is dropped.
 */
function fragmentOk(fragment: string, redact: (text: string) => string, inShare = false, prefix: readonly string[] = []): boolean {
  if (!fragment) return true;
  const route = /^!?\//.exec(fragment);
  if (route) {
    const [path = "", query] = fragment.slice(route[0].length - 1).split(/\?(.*)/s);
    if (!/^[A-Za-z0-9/_.~%-]*$/.test(path)) return false;
    if (!pathOk(path, redact, inShare, prefix)) return false;
    return query === undefined || paramsOk(new URLSearchParams(query), redact, true);
  }
  if (!fragment.includes("=")) {
    const anchor = decode(fragment);
    return anchor !== undefined && plainAnchor(anchor) && !credentialSegment(anchor) && redact(anchor) === anchor;
  }
  // Parameters only: `name=value` pairs joined by `&`. A bare key with padding (`<key>=`) or other separators
  // (`<key>?view=1`, `<key>;view=1`, `room=<id>|<key>`) fails the name or value check.
  return paramsOk(new URLSearchParams(fragment), redact, true);
}

/**
 * The URL to keep for reopening in a continuation, or undefined when it must not be stored. It is dropped when
 * it, or any decoded part of it, contains a registered secret (`redact` changes it); when it is a sign-in,
 * verification, reset or callback link (by its path, whatever its token looks like); when a path segment,
 * fragment or parameter looks like a key, token or ID (padded or not), or the fragment is anything but a plain
 * anchor, route or parameters; when it carries user info, credential-like parameter names or an email address;
 * or when it is not a plain http(s) page. Anything ambiguous is dropped: the cost is only that a continuation
 * starts from the site instead of that page.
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
  if (!pathOk(parsed.pathname, redact)) return undefined;
  if (!paramsOk(parsed.searchParams, redact, false)) return undefined;
  const pathSegments = parsed.pathname.split("/").filter(Boolean);
  if (!fragmentOk(parsed.hash.replace(/^#/, ""), redact, sharePath(parsed.pathname), pathSegments)) return undefined;
  return trimmed;
}
