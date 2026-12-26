/**
 * Signed task webhooks.
 *
 * Delivery: POST JSON `{event, task, question?, deliveredAt}` with headers `X-Penny-Event`,
 * `X-Penny-Delivery`, `X-Penny-Timestamp` (unix seconds) and, when a secret is set,
 * `X-Penny-Signature: sha256=<hex>` = HMAC-SHA256(secret, "<timestamp>.<raw body>"). Receivers should
 * recompute it (see {@link verifySignature}) and reject old timestamps. Failed deliveries (network
 * error, timeout, 429, 5xx) are retried with exponential backoff; redirects are never followed.
 *
 * SSRF policy ({@link assertCallbackUrlAllowed}): only https is accepted, plus http to loopback; URLs
 * with credentials are rejected; the host is resolved and refused if any address is private,
 * link-local, CGNAT, multicast or otherwise non-public. Exempt: loopback, hosts listed in
 * `config.callbacks.allowedHosts`, and the operator-configured `callbacks.url` host. Residual risk:
 * the name is resolved again by fetch, so a hostile DNS server could rebind between check and use;
 * keep per-task callbackUrl off untrusted callers if that matters.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config, SecretRef } from "../config/schema.js";
import { resolveSecretRef } from "../config/load.js";
import type { Question, Redactor, Task } from "../types.js";
import { errorMessage, InvalidInputError } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import { sleep as defaultSleep } from "../util/time.js";

export type WebhookEvent = "task.finished" | "task.waiting_input";

export interface WebhookSender {
  /** Deliver an event. Never throws: failures are logged. */
  send(task: Task, event: WebhookEvent, extra?: { question?: Question }): Promise<void>;
}

export interface WebhookDeps {
  config: Config["callbacks"];
  resolveSecret?: (ref: SecretRef) => Promise<string | undefined>;
  fetch?: typeof fetch;
  logger: Logger;
  redactor?: Redactor;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  lookup?: (host: string) => Promise<string[]>;
}

/** HMAC-SHA256 signature header value for a delivery. */
export function signPayload(secret: string, timestamp: string | number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** Constant-time check of an `X-Penny-Signature` header, with a replay window on the timestamp. */
export function verifySignature(secret: string, timestamp: string, body: string, header: string, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = Buffer.from(signPayload(secret, timestamp, body));
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function ipv4Private(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

function embeddedIpv4(ip: string): string | undefined {
  const mapped = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex?.[1] || !hex[2]) return undefined;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True for loopback, private, link-local, CGNAT, multicast, unspecified and unique-local addresses. */
export function isNonPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().split("%")[0] ?? "";
  const kind = isIP(ip);
  if (kind === 4) {
    const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
    return ipv4Private(a, b, c);
  }
  if (kind !== 6) return true;
  const v4 = embeddedIpv4(ip);
  if (v4) return isNonPublicAddress(v4);
  const groups = ip.split(":");
  const first = parseInt(groups[0] || "0", 16);
  if (first === 0x2002) {
    const hi = parseInt(groups[1] || "0", 16);
    const lo = parseInt(groups[2] || "0", 16);
    return isNonPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return first === 0 || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || ip.startsWith("64:ff9b:") || ip.startsWith("2001:db8:");
}

function isLoopback(address: string): boolean {
  const ip = address.toLowerCase();
  const v4 = embeddedIpv4(ip) ?? ip;
  return v4 === "::1" || /^127\./.test(v4);
}

export interface UrlPolicy {
  allowedHosts: readonly string[];
  /** The operator-configured URL, trusted like an allowlist entry. */
  trustedUrl?: string;
  lookup?: (host: string) => Promise<string[]>;
}

const defaultLookup = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((r) => r.address);

/** Throws {@link InvalidInputError} when the callback URL violates the SSRF policy described in the module docs. */
export async function assertCallbackUrlAllowed(rawUrl: string, policy: UrlPolicy): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new InvalidInputError("callback URL is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InvalidInputError("callback URL must use https");
  if (url.username || url.password) throw new InvalidInputError("callback URL must not contain credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const trusted = policy.trustedUrl ? safeHost(policy.trustedUrl) : undefined;
  const exempt = policy.allowedHosts.some((h) => h.toLowerCase() === host) || trusted === host;
  const addresses = isIP(host) ? [host] : host === "localhost" ? ["127.0.0.1"] : await (policy.lookup ?? defaultLookup)(host);
  if (addresses.length === 0) throw new InvalidInputError(`callback host ${host} did not resolve`);
  const loopback = addresses.every(isLoopback);
  if (url.protocol === "http:" && !loopback && !exempt) throw new InvalidInputError("callback URL must use https (http is only allowed for localhost)");
  if (!loopback && !exempt && addresses.some(isNonPublicAddress)) throw new InvalidInputError(`callback host ${host} resolves to a non-public address`);
  return url;
}

function safeHost(raw: string): string | undefined {
  try {
    return new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return undefined;
  }
}

class PermanentFailure extends Error {}

export function createWebhookSender(deps: WebhookDeps): WebhookSender {
  const { config, logger } = deps;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => defaultSleep(ms));
  const now = deps.now ?? (() => new Date());
  const resolveSecret = deps.resolveSecret ?? ((ref: SecretRef) => resolveSecretRef(ref));

  async function attempt(url: URL, body: string, headers: Record<string, string>): Promise<void> {
    const res = await doFetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(config.timeoutMs) });
    // Only the status matters. Don't hold a streaming response open across retries.
    void res.body?.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return;
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
    throw new PermanentFailure(`HTTP ${res.status}`);
  }

  return {
    async send(task, event, extra) {
      const target = task.spec.callbackUrl ?? config.url;
      if (!target) return;
      const checkTarget = () => assertCallbackUrlAllowed(target, { allowedHosts: config.allowedHosts, trustedUrl: config.url, lookup: deps.lookup });

      // The initial lookup and subsequent POSTs share one retry budget per delivery.
      let retries = 0;
      async function retry<T>(operation: () => Promise<T>): Promise<T> {
        for (;;) {
          try {
            return await operation();
          } catch (err) {
            if (err instanceof PermanentFailure || err instanceof InvalidInputError || retries >= config.retries) throw err;
            await sleep(Math.min(500 * 2 ** retries, 30_000));
            retries++;
          }
        }
      }

      let host = "callback";
      try {
        const url = await retry(checkTarget);
        host = url.host;
        const taskCopy = structuredClone(task);
        delete taskCopy.spec.callbackSecret;
        const payload = { event, task: taskCopy, ...(extra?.question ? { question: extra.question } : {}), deliveredAt: now().toISOString() };
        const body = JSON.stringify(deps.redactor ? deps.redactor.redactValue(payload) : payload);
        const secret = task.spec.callbackSecret ?? (config.secret ? await resolveSecret(config.secret) : undefined);
        const timestamp = String(Math.floor(now().getTime() / 1000));
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "user-agent": "penny-cua",
          "x-penny-event": event,
          "x-penny-delivery": randomUUID(),
          "x-penny-timestamp": timestamp,
          ...(secret ? { "x-penny-signature": signPayload(secret, timestamp, body) } : {}),
        };
        await retry(async () => attempt(await checkTarget(), body, headers));
      } catch (err) {
        logger.warn("webhook delivery failed", { host, event, task: task.id, error: errorMessage(err) });
      }
    },
  };
}
