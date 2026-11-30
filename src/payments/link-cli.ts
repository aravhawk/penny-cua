import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PennyError } from "../util/errors.js";

/** An error reported by link-cli (a JSON object with a code and message), or by running it at all. */
export class LinkError extends PennyError {
  constructor(
    message: string,
    readonly linkCode: string,
    hint?: string,
  ) {
    super(message, `link_${linkCode.toLowerCase()}`, 502, hint);
    this.name = "LinkError";
  }
  get retryable(): boolean {
    return this.linkCode === "POLLING_TIMEOUT";
  }
}

export interface RunOptions {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
}
export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type LinkRunner = (binary: string, args: string[], opts: RunOptions) => Promise<RunResult>;

/** Runs the binary without a shell. Never rejects: a spawn failure is a null exit code with the reason in stderr. */
export const runLink: LinkRunner = (binary, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env: opts.env, shell: false, ...(opts.signal ? { signal: opts.signal } : {}), timeout: opts.timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => resolve({ code: null, stdout, stderr: err.name === "AbortError" ? "aborted" : err.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

export interface SpendRequest {
  id: string;
  status: string;
  approvalUrl?: string;
  amount?: number;
  currency?: string;
  statusDetails?: unknown;
}

export interface NextAction {
  type?: string;
  resolution?: string;
  message?: string;
  url?: string;
}

export interface UserInfo {
  country?: string;
  limits?: { perTransaction?: number | null; dailyRemaining?: number | null; dailyLimit?: number | null };
  verification?: { status: string; actionUrl?: string };
}

export interface AuthStatus {
  authenticated: boolean;
  pending?: boolean;
  verificationUrl?: string;
  phrase?: string;
  scope?: string;
  updateAvailable?: string;
}

export interface CardCredentials {
  number: string;
  cvc: string;
  expMonth: string;
  expYear: string;
  name?: string;
  line1?: string;
  postalCode?: string;
}

export interface LinkCliOptions {
  /** Path of the link-cli binary, or a bare name looked up on PATH. */
  binary: string;
  /** penny-cua's own Link session, so it never shares the one a person uses in their terminal. */
  authFile: string;
  /** Create testmode spend requests: test cards, nothing is charged. */
  test?: boolean;
  run?: LinkRunner;
  env?: NodeJS.ProcessEnv;
}

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const num = (value: unknown): number | null | undefined => (typeof value === "number" ? value : value === null ? null : undefined);

/** Quote a value for link-cli's key:value flags: commas and colons separate keys, so they cannot appear in a value. */
export const flagValue = (text: string): string => text.replace(/[,:\r\n]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Thin wrapper over the link-cli binary (Link by Stripe, @stripe/link-cli). Every call is an argv array with no shell,
 * output is parsed from --format json, and a zero exit code is never taken for success: callers read the status field.
 */
export class LinkCli {
  readonly authFile: string;
  readonly binary: string;
  private readonly run: LinkRunner;
  private readonly test: boolean;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: LinkCliOptions) {
    this.binary = opts.binary;
    this.authFile = opts.authFile;
    this.test = opts.test ?? false;
    this.run = opts.run ?? runLink;
    this.env = opts.env ?? process.env;
  }

  /** True once `auth login` has been started or completed for penny-cua. */
  hasSession(): boolean {
    return existsSync(this.authFile);
  }

  private async call(args: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown[]> {
    mkdirSync(dirname(this.authFile), { recursive: true, mode: 0o700 });
    const env = { ...this.env, LINK_AUTH_FILE: this.authFile, NO_UPDATE_NOTIFIER: "1" };
    const res = await this.run(this.binary, [...args, "--format", "json"], { env, ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: opts.timeoutMs ?? 60_000 });
    if (res.code === null) {
      throw new LinkError(`could not run link-cli (${this.binary}): ${res.stderr.trim() || "no output"}`, "NOT_INSTALLED", "Install it with: penny-cua payments setup");
    }
    const text = res.stdout.trim();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : [];
    } catch {
      if (res.code !== 0) throw new LinkError(`link-cli failed: ${(res.stderr || text).trim().split("\n")[0] ?? "no output"}`, "UNKNOWN");
      throw new LinkError("link-cli printed output penny-cua could not read", "BAD_OUTPUT");
    }
    if (!Array.isArray(parsed)) {
      const err = asRecord(parsed);
      if (res.code !== 0 || str(err["code"])) {
        const message = str(err["message"]) ?? "link-cli failed";
        throw new LinkError(message, /not authenticated/i.test(message) ? "NOT_AUTHENTICATED" : (str(err["code"]) ?? "UNKNOWN"));
      }
      return [parsed];
    }
    if (res.code !== 0) throw new LinkError(`link-cli failed with exit code ${res.code}${res.stderr.trim() ? `: ${res.stderr.trim().split("\n")[0]}` : ""}`, "UNKNOWN");
    return parsed;
  }

  async version(): Promise<string | undefined> {
    const res = await this.run(this.binary, ["--version"], { env: { ...this.env, NO_UPDATE_NOTIFIER: "1" }, timeoutMs: 15_000 });
    return res.code === 0 ? res.stdout.trim().split("\n")[0] : undefined;
  }

  async authStatus(opts: { intervalSec?: number; maxAttempts?: number; timeoutSec?: number; signal?: AbortSignal } = {}): Promise<AuthStatus> {
    const args = ["auth", "status"];
    if (opts.intervalSec) args.push("--interval", String(opts.intervalSec), "--max-attempts", String(opts.maxAttempts ?? 0), "--timeout", String(opts.timeoutSec ?? 300));
    try {
      const out = await this.call(args, { ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: ((opts.timeoutSec ?? 0) + 30) * 1000 || 60_000 });
      const last = asRecord(out.at(-1));
      return {
        authenticated: last["authenticated"] === true,
        ...(last["pending"] === true ? { pending: true } : {}),
        ...(str(last["verification_url"]) ? { verificationUrl: str(last["verification_url"]) as string } : {}),
        ...(str(last["phrase"]) ? { phrase: str(last["phrase"]) as string } : {}),
        ...(str(last["scope"]) ? { scope: str(last["scope"]) as string } : {}),
        ...(str(asRecord(last["update"])["latest_version"]) ? { updateAvailable: str(asRecord(last["update"])["latest_version"]) as string } : {}),
      };
    } catch (err) {
      if (err instanceof LinkError && err.linkCode === "NOT_AUTHENTICATED") return { authenticated: false };
      throw err;
    }
  }

  /** Starts a device login with payment scope only. Returns what the person must open and the phrase to match. */
  async login(clientName: string): Promise<{ verificationUrl: string; phrase: string }> {
    const out = await this.call(["auth", "login", "--client-name", clientName, "--no-financial-insights"]);
    const first = asRecord(out[0]);
    const verificationUrl = str(first["verification_url"]);
    const phrase = str(first["phrase"]);
    if (!verificationUrl || !phrase) throw new LinkError("link-cli did not return a verification URL", "BAD_OUTPUT");
    return { verificationUrl, phrase };
  }

  async logout(): Promise<void> {
    await this.call(["auth", "logout"]);
  }

  async userInfo(): Promise<UserInfo> {
    const info = asRecord((await this.call(["user-info", "retrieve"]))[0]);
    const limits = asRecord(info["agent_wallet_spend_limits"]);
    const daily = asRecord(limits["daily"]);
    const verification = asRecord(info["agent_wallet_verification_requirement"]);
    const perTransaction = num(asRecord(limits["per_transaction"])["limit"]);
    return {
      ...(str(asRecord(info["address"])["country"]) ? { country: (str(asRecord(info["address"])["country"]) as string).toUpperCase() } : {}),
      limits: {
        ...(perTransaction !== undefined ? { perTransaction } : {}),
        ...(num(daily["remaining"]) !== undefined ? { dailyRemaining: num(daily["remaining"]) as number | null } : {}),
        ...(num(daily["limit"]) !== undefined ? { dailyLimit: num(daily["limit"]) as number | null } : {}),
      },
      ...(str(verification["status"]) ? { verification: { status: str(verification["status"]) as string, ...(str(verification["action_url"]) ? { actionUrl: str(verification["action_url"]) as string } : {}) } } : {}),
    };
  }

  private spendRequest(raw: unknown): SpendRequest {
    const outer = asRecord(raw);
    const r = typeof outer["id"] === "string" ? outer : asRecord(outer["spend_request"]);
    const id = str(r["id"]);
    const status = str(r["status"]);
    if (!id || !status) throw new LinkError("link-cli returned a spend request without an id or status", "BAD_OUTPUT");
    return {
      id,
      status,
      ...(str(r["approval_url"]) ? { approvalUrl: str(r["approval_url"]) as string } : {}),
      ...(typeof r["amount"] === "number" ? { amount: r["amount"] } : {}),
      ...(str(r["currency"]) ? { currency: str(r["currency"]) as string } : {}),
      ...(r["status_details"] !== undefined ? { statusDetails: r["status_details"] } : {}),
    };
  }

  /** Creates a card spend request and asks Link to notify the person for approval. Amounts are minor units. */
  async createSpendRequest(input: {
    merchantName: string;
    merchantUrl: string;
    amount: number;
    currency: string;
    context: string;
    lineItems: Array<{ name: string; unitAmount: number; quantity: number }>;
    idempotencyKey: string;
  }): Promise<SpendRequest> {
    const args = [
      "spend-request",
      "create",
      "--merchant-name",
      flagValue(input.merchantName),
      "--merchant-url",
      input.merchantUrl,
      "--amount",
      String(input.amount),
      "--currency",
      input.currency.toLowerCase(),
      "--context",
      input.context,
      "--total",
      `type:total,display_text:Total,amount:${input.amount}`,
      "--idempotency-key",
      input.idempotencyKey,
      "--request-approval",
    ];
    for (const item of input.lineItems) args.push("--line-item", `name:${flagValue(item.name)},unit_amount:${item.unitAmount},quantity:${item.quantity}`);
    if (this.test) args.push("--test");
    const out = await this.call(args);
    return this.spendRequest(out[0]);
  }

  /** One look at a spend request, or a bounded wait for its status to change. A zero exit code is not approval: read the status. */
  async retrieve(id: string, opts: { intervalSec?: number; maxAttempts?: number; timeoutSec?: number; signal?: AbortSignal } = {}): Promise<SpendRequest> {
    const args = ["spend-request", "retrieve", id];
    if (opts.intervalSec) args.push("--interval", String(opts.intervalSec), "--max-attempts", String(opts.maxAttempts ?? 0), "--timeout", String(opts.timeoutSec ?? 600));
    const out = await this.call(args, { ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: ((opts.timeoutSec ?? 0) + 30) * 1000 || 60_000 });
    return this.spendRequest(out.at(-1));
  }

  /** Writes the full card to `file` (mode 0600, created by link-cli). Stdout carries only the redacted request, which this returns so the caller can check its status. */
  async retrieveCardToFile(id: string, file: string): Promise<SpendRequest> {
    return this.spendRequest((await this.call(["spend-request", "retrieve", id, "--include", "card", "--output-file", file])).at(-1));
  }

  async cancel(id: string): Promise<void> {
    await this.call(["spend-request", "cancel", id]);
  }

  async report(input: { domain: string; outcome: "success" | "blocked" | "abandoned"; spendRequestId: string; tags?: string[] }): Promise<void> {
    const args = ["report", "--domain", input.domain, "--outcome", input.outcome, "--spend-request-id", input.spendRequestId];
    for (const tag of input.tags ?? []) args.push("--tag", tag);
    await this.call(args);
  }
}

/** Reads the card file link-cli wrote. The card may be the whole file or sit under a "card" key. */
export function parseCard(raw: unknown): CardCredentials {
  const outer = asRecord(raw);
  const card = typeof outer["number"] === "string" ? outer : asRecord(outer["card"]);
  const number = str(card["number"])?.replace(/\s+/g, "");
  const cvc = str(card["cvc"]);
  const expMonth = card["exp_month"] === undefined ? undefined : String(card["exp_month"]);
  const expYear = card["exp_year"] === undefined ? undefined : String(card["exp_year"]);
  if (!number || !cvc || !expMonth || !expYear) throw new LinkError("link-cli returned a card without a number, cvc or expiry", "BAD_OUTPUT");
  const billing = asRecord(card["billing_address"]);
  return {
    number,
    cvc,
    expMonth,
    expYear,
    ...(str(billing["name"]) ? { name: str(billing["name"]) as string } : {}),
    ...(str(billing["line1"]) ? { line1: str(billing["line1"]) as string } : {}),
    ...(str(billing["postal_code"]) ? { postalCode: str(billing["postal_code"]) as string } : {}),
  };
}

/** The step-up a requires_action spend request is waiting on, read from the request itself. */
export function nextActionOf(request: SpendRequest): NextAction | undefined {
  const action = asRecord(asRecord(asRecord(request.statusDetails)["requires_action"])["next_action"]);
  if (Object.keys(action).length === 0) return undefined;
  return {
    ...(str(action["type"]) ? { type: str(action["type"]) as string } : {}),
    ...(str(action["resolution"]) ? { resolution: str(action["resolution"]) as string } : {}),
    ...((str(action["display_message"]) ?? str(action["message"])) ? { message: (str(action["display_message"]) ?? str(action["message"])) as string } : {}),
    ...(str(action["action_url"]) ? { url: str(action["action_url"]) as string } : {}),
  };
}
