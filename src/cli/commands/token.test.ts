import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema } from "../../config/schema.js";
import { paths } from "../../config/paths.js";
import { AuditLog } from "../../server/auth/audit.js";
import { PairingStore } from "../../server/auth/pairing.js";
import { TokenStore } from "../../server/auth/tokens.js";
import { register, serverBaseUrl } from "./token.js";

let home: string;
let lines: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-cli-"));
  lines = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function run(args: string[], serverCfg: Record<string, unknown> = {}): Promise<string> {
  const config = configSchema.parse({ server: { port: 8788, ...serverCfg } });
  const program = new Command().exitOverride();
  register(program, { config, paths: paths(home) }, (l) => lines.push(l));
  lines.length = 0;
  await program.parseAsync(["node", "penny-cua", "token", ...args]);
  return lines.join("\n");
}

describe("penny-cua token", () => {
  it("create prints the token once with client snippets and stores only a hash", async () => {
    const out = await run(["create", "hark", "--scopes", "tasks,vault:read", "--ttl-days", "30"], { publicUrl: "https://penny.example.com" });
    const secret = /pcua_[A-Za-z0-9_-]{43}/.exec(out)?.[0] ?? "";
    expect(secret).not.toBe("");
    expect(out).toContain("https://penny.example.com/mcp");
    expect(out).toContain("Authorization");
    expect(out).toContain("curl");
    expect(out).toContain("mcp-remote");
    const store = new TokenStore(paths(home).tokensFile, { defaultTtlDays: 90 });
    expect(store.verify(secret)).toMatchObject({ ok: true, token: { name: "hark", scopes: ["tasks", "vault:read"] } });
    const listed = await run(["list"]);
    expect(listed).toContain("hark");
    expect(listed).not.toContain(secret);
  });

  it("create --out keeps the secret off the terminal and in a private file, and the normal output warns about pasting it", async () => {
    const file = join(home, "client.txt");
    const quiet = await run(["create", "kept", "--out", file]);
    const secret = /pcua_[A-Za-z0-9_-]{43}/.exec(readFileSync(file, "utf8"))?.[0] ?? "";
    expect(secret).not.toBe("");
    expect(quiet).not.toContain(secret);
    expect(quiet).toContain(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("mcp-remote");
    expect(await run(["create", "shown"])).toContain("never into a chat");
  });

  it("applies the configured default TTL and supports --ttl-days 0", async () => {
    await run(["create", "default"]);
    await run(["create", "forever", "--ttl-days", "0"]);
    const byName = Object.fromEntries(new TokenStore(paths(home).tokensFile, { defaultTtlDays: 90 }).list().map((t) => [t.name, t]));
    expect(byName["default"]?.expiresAt).toBeDefined();
    expect(byName["forever"]?.expiresAt).toBeUndefined();
  });

  it("rejects unknown scopes and bad numbers", async () => {
    await expect(run(["create", "x", "--scopes", "root"])).rejects.toThrow(/unknown scope/);
    await expect(run(["create", "x", "--ttl-days", "abc"])).rejects.toThrow();
  });

  it("list --json is machine readable and never contains hashes", async () => {
    await run(["create", "a"]);
    const parsed = JSON.parse(await run(["list", "--json"])) as Array<Record<string, unknown>>;
    expect(parsed[0]).toMatchObject({ name: "a", kind: "api" });
    expect(parsed[0]).not.toHaveProperty("hash");
  });

  it("revoke and rotate work by name", async () => {
    const created = await run(["create", "svc"]);
    const old = /pcua_[A-Za-z0-9_-]{43}/.exec(created)?.[0] ?? "";
    const rotatedOut = await run(["rotate", "svc", "--grace-sec", "60"]);
    const fresh = /pcua_[A-Za-z0-9_-]{43}/.exec(rotatedOut)?.[0] ?? "";
    const store = new TokenStore(paths(home).tokensFile, { defaultTtlDays: 90 });
    expect(store.verify(old).ok).toBe(true);
    expect(store.verify(fresh).ok).toBe(true);
    await run(["revoke", "svc"]);
    expect(store.verify(fresh)).toMatchObject({ ok: false, reason: "revoked" });
    await expect(run(["revoke", "ghost"])).rejects.toThrow(/not found/);
  });

  it("pair writes a code the daemon-side store accepts and warns when OAuth is off", async () => {
    const out = await run(["pair", "--scopes", "tasks"]);
    expect(out).toContain("server.oauth.enabled is false");
    const code = /Pairing code: ([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(out)?.[1] ?? "";
    expect(code).not.toBe("");
    const store = new PairingStore(join(paths(home).authDir, "pairing.json"), { ttlSec: 300 });
    expect(store.consume(code)).toEqual({ scopes: ["tasks"] });
    const enabled = await run(["pair"], { oauth: { enabled: true } });
    expect(enabled).not.toContain("Warning");
  });

  it("audit prints recent entries", async () => {
    expect(await run(["audit"])).toContain("empty");
    const log = new AuditLog(paths(home).auditLog);
    for (let i = 0; i < 5; i++) log.record({ client: "c", action: `a${i}`, outcome: "ok" });
    const out = await run(["audit", "--tail", "2"]);
    expect(out.split("\n")).toHaveLength(2);
    expect(out).toContain("a4");
  });

  it("derives the base URL from host/port when no publicUrl is set", () => {
    expect(serverBaseUrl(configSchema.parse({ server: { host: "0.0.0.0", port: 9000 } }))).toBe("http://127.0.0.1:9000");
    expect(serverBaseUrl(configSchema.parse({ server: { publicUrl: "https://x.example.com/" } }))).toBe("https://x.example.com");
  });
});
