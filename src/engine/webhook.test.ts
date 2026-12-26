import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { EMPTY_USAGE, type Task } from "../types.js";
import { silentLogger } from "../util/logger.js";
import { SecretRedactor } from "../util/redact.js";
import { assertCallbackUrlAllowed, createWebhookSender, isNonPublicAddress, signPayload, verifySignature, type WebhookDeps } from "./webhook.js";

const task = (spec: Task["spec"] = { prompt: "p" }): Task => ({ id: "task_1", spec, status: "succeeded", agent: "a", createdAt: "2026-01-01T00:00:00Z", usage: { ...EMPTY_USAGE } });
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

interface Call {
  url: string;
  init: RequestInit;
}

function sender(over: Partial<WebhookDeps> & { statuses?: number[]; callbacks?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const statuses = [...(over.statuses ?? [200])];
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const status = statuses.length > 1 ? (statuses.shift() as number) : (statuses[0] as number);
    if (status === -1) throw new Error("network down");
    return new Response("", { status });
  }) as typeof fetch;
  const config = configSchema.parse({ callbacks: { url: "https://hooks.example.com/penny", secret: "topsecret", retries: 3, ...over.callbacks } }).callbacks;
  const warnings: string[] = [];
  const logger = { ...silentLogger, warn: (m: string, meta?: Record<string, unknown>) => void warnings.push(`${m} ${JSON.stringify(meta)}`) };
  const s = createWebhookSender({ config, fetch: fetchImpl, logger, sleep: async (ms) => void sleeps.push(ms), lookup: publicLookup, now: () => new Date("2026-03-02T00:00:00Z"), ...over });
  return { s, calls, sleeps, warnings };
}

describe("signatures", () => {
  it("signs timestamp.body with HMAC-SHA256 and verifies in constant time", () => {
    const sig = signPayload("k", "1700000000", '{"a":1}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature("k", "1700000000", '{"a":1}', sig, 300, 1700000100)).toBe(true);
    expect(verifySignature("k", "1700000000", '{"a":2}', sig, 300, 1700000100)).toBe(false);
    expect(verifySignature("other", "1700000000", '{"a":1}', sig, 300, 1700000100)).toBe(false);
    expect(verifySignature("k", "1700000000", '{"a":1}', sig, 300, 1700001000)).toBe(false);
    expect(verifySignature("k", "abc", "x", sig)).toBe(false);
  });
});

describe("createWebhookSender", () => {
  it("posts a signed JSON event and never leaks the per-task secret", async () => {
    const { s, calls } = sender();
    await s.send(task({ prompt: "p", callbackSecret: "per-task-secret" }), "task.finished");
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init.headers as Record<string, string>;
    const body = String(calls[0]?.init.body);
    expect(headers["x-penny-event"]).toBe("task.finished");
    expect(headers["x-penny-timestamp"]).toBe(String(Math.floor(Date.parse("2026-03-02T00:00:00Z") / 1000)));
    expect(headers["x-penny-signature"]).toBe(signPayload("per-task-secret", headers["x-penny-timestamp"] as string, body));
    expect(body).not.toContain("per-task-secret");
    expect(JSON.parse(body)).toMatchObject({ event: "task.finished", task: { id: "task_1" }, deliveredAt: "2026-03-02T00:00:00.000Z" });
    expect(calls[0]?.init.redirect).toBe("manual");
  });

  it("uses the configured secret and default URL, and includes the question", async () => {
    const { s, calls } = sender();
    await s.send(task(), "task.waiting_input", { question: { id: "q1", taskId: "task_1", kind: "text", prompt: "Name?", createdAt: "", expiresAt: "" } });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(calls[0]?.url).toBe("https://hooks.example.com/penny");
    expect(headers["x-penny-signature"]).toBe(signPayload("topsecret", headers["x-penny-timestamp"] as string, String(calls[0]?.init.body)));
    expect(JSON.parse(String(calls[0]?.init.body)).question.prompt).toBe("Name?");
  });

  it("is a no-op without a target and sends unsigned when no secret exists", async () => {
    const none = sender({ callbacks: { url: undefined, secret: undefined } });
    await none.s.send(task(), "task.finished");
    expect(none.calls).toHaveLength(0);
    const unsigned = sender({ callbacks: { secret: undefined } });
    await unsigned.s.send(task({ prompt: "p", callbackUrl: "https://other.example.com/x" }), "task.finished");
    expect((unsigned.calls[0]?.init.headers as Record<string, string>)["x-penny-signature"]).toBeUndefined();
    expect(unsigned.calls[0]?.url).toBe("https://other.example.com/x");
  });

  it("redacts registered secrets in the payload", async () => {
    const redactor = new SecretRedactor();
    redactor.add("hunter2-secret");
    const { s, calls } = sender({ redactor });
    await s.send({ ...task(), lastActivity: "typed hunter2-secret" }, "task.finished");
    expect(String(calls[0]?.init.body)).not.toContain("hunter2-secret");
  });

  it("retries 5xx, 429 and network errors with exponential backoff", async () => {
    const { s, calls, sleeps } = sender({ statuses: [503, -1, 429, 200] });
    await s.send(task(), "task.finished");
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  it("shares the retry budget between the first DNS lookup and the POST", async () => {
    let lookups = 0;
    const { s, calls, sleeps } = sender({
      callbacks: { retries: 1 },
      statuses: [503, 200],
      lookup: async () => {
        if (++lookups === 1) throw new Error("getaddrinfo EAI_AGAIN");
        return publicLookup();
      },
    });
    await s.send(task(), "task.finished");
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([500]);
    expect(lookups).toBe(3); // failed lookup, successful preflight, then recheck before POST
  });

  it("releases unread response streams on retry and success", async () => {
    const cancelled: number[] = [];
    const statuses = [503, 200];
    const { s } = sender({
      fetch: async () => {
        const status = statuses.shift()!;
        return new Response(new ReadableStream({ cancel: () => void cancelled.push(status) }), { status });
      },
    });
    await s.send(task(), "task.finished");
    expect(cancelled).toEqual([503, 200]);
  });

  it("gives up after the configured retries and logs without throwing", async () => {
    const { s, calls, warnings } = sender({ statuses: [500], callbacks: { retries: 2 } });
    await expect(s.send(task(), "task.finished")).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(warnings[0]).toContain("webhook delivery failed");
    expect(warnings[0]).not.toContain("topsecret");
  });

  it("does not retry other 4xx or follow redirects", async () => {
    const bad = sender({ statuses: [400] });
    await bad.s.send(task(), "task.finished");
    expect(bad.calls).toHaveLength(1);
    const redirect = sender({ statuses: [302] });
    await redirect.s.send(task(), "task.finished");
    expect(redirect.calls).toHaveLength(1);
  });

  it("refuses private targets before sending", async () => {
    const { s, calls, warnings } = sender({ lookup: async () => ["10.0.0.5"] });
    await s.send(task({ prompt: "p", callbackUrl: "https://internal.example.com/hook" }), "task.finished");
    expect(calls).toHaveLength(0);
    expect(warnings[0]).toContain("non-public");
  });
});

describe("assertCallbackUrlAllowed", () => {
  const policy = { allowedHosts: [] as string[], lookup: publicLookup };
  const reject = (url: string, p = policy) => expect(assertCallbackUrlAllowed(url, p)).rejects.toThrow();

  it("accepts public https hosts", async () => {
    await expect(assertCallbackUrlAllowed("https://hooks.example.com/a", policy)).resolves.toBeInstanceOf(URL);
  });

  it("rejects bad schemes, credentials, plain http and unresolvable hosts", async () => {
    await reject("ftp://example.com");
    await reject("not a url");
    await reject("https://user:pw@example.com/");
    await reject("http://example.com/");
    await reject("https://gone.example.com/", { ...policy, lookup: async () => [] });
  });

  it("rejects private, link-local, metadata and mixed DNS answers", async () => {
    for (const ip of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      await reject("https://x.example.com", { ...policy, lookup: async () => [ip] });
    }
    await reject("https://x.example.com", { ...policy, lookup: async () => ["93.184.216.34", "10.0.0.1"] });
    await reject("https://192.168.0.10/hook");
    await reject("https://[::ffff:a00:1]/hook");
  });

  it("allows loopback over http and https", async () => {
    await expect(assertCallbackUrlAllowed("http://localhost:3000/hook", policy)).resolves.toBeInstanceOf(URL);
    await expect(assertCallbackUrlAllowed("http://127.0.0.1:3000/hook", policy)).resolves.toBeInstanceOf(URL);
    await expect(assertCallbackUrlAllowed("https://[::1]/hook", policy)).resolves.toBeInstanceOf(URL);
  });

  it("exempts allowlisted hosts and the operator-configured URL", async () => {
    const lookup = async (): Promise<string[]> => ["10.0.0.7"];
    await expect(assertCallbackUrlAllowed("http://hooks.lan/x", { allowedHosts: ["HOOKS.lan"], lookup })).resolves.toBeInstanceOf(URL);
    await expect(assertCallbackUrlAllowed("https://trusted.lan/x", { allowedHosts: [], trustedUrl: "https://trusted.lan/other", lookup })).resolves.toBeInstanceOf(URL);
    await reject("https://other.lan/x", { allowedHosts: ["hooks.lan"], lookup });
  });
});

describe("isNonPublicAddress", () => {
  it("classifies addresses", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.0.1", "172.31.255.255", "169.254.1.1", "198.18.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "not-an-ip"]) expect(isNonPublicAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2002:808:808::1"]) expect(isNonPublicAddress(ip), ip).toBe(false);
  });

  it("treats IPv4-compatible, 6to4-wrapped and documentation IPv6 addresses as non-public", async () => {
    for (const ip of ["::7f00:1", "::a00:1", "2002:7f00:1::", "2002:a00:1::1", "2001:db8::1"]) expect(isNonPublicAddress(ip), ip).toBe(true);
    await expect(assertCallbackUrlAllowed("https://[::127.0.0.1]/hook", { allowedHosts: [] })).rejects.toThrow(/non-public/);
  });
});
