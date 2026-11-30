import { join } from "node:path";
import type { Command } from "commander";
import type { Config } from "../../config/schema.js";
import type { Paths } from "../../config/paths.js";
import { AuditLog } from "../../server/auth/audit.js";
import { PairingStore } from "../../server/auth/pairing.js";
import { TokenStore, parseScopes, type TokenInfo } from "../../server/auth/tokens.js";
import { InvalidInputError } from "../../util/errors.js";
import { writeFileAtomic } from "../../util/fs.js";

export interface TokenCommandContext {
  config: Config;
  paths: Paths;
}

/** Public base URL clients should use: server.publicUrl, else the listen address. */
export function serverBaseUrl(config: Config): string {
  if (config.server.publicUrl) return config.server.publicUrl;
  const host = ["0.0.0.0", "::"].includes(config.server.host) ? "127.0.0.1" : config.server.host;
  return `http://${host.includes(":") ? `[${host}]` : host}:${config.server.port}`;
}

function parseIntOption(value: string, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidInputError(`${label} must be a non-negative integer`);
  return n;
}

function status(t: TokenInfo, now = Date.now()): string {
  if (t.revokedAt) return "revoked";
  if (t.expiresAt && Date.parse(t.expiresAt) <= now) return "expired";
  return "active";
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd()).join("\n");
}

function clientSnippets(mcpUrl: string, token: string): string {
  const header = `Bearer ${token}`;
  return [
    "MCP client config (clients with remote Streamable HTTP support: Claude Code, Cursor, VS Code, ...):",
    JSON.stringify({ mcpServers: { "penny-cua": { type: "http", url: mcpUrl, headers: { Authorization: header } } } }, null, 2),
    "",
    "Clients that only speak stdio (Claude Desktop config file) can bridge with mcp-remote:",
    JSON.stringify({ mcpServers: { "penny-cua": { command: "npx", args: ["-y", "mcp-remote", mcpUrl, "--header", "Authorization:${PENNY_AUTH}"], env: { PENNY_AUTH: header } } } }, null, 2),
    "",
    "Quick check with curl:",
    `curl -sS ${mcpUrl} -H 'Authorization: ${header}' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
  ].join("\n");
}

/**
 * Register `penny-cua token ...`. The CLI edits the same hashed token file the daemon reads
 * (the daemon re-reads it on change) and hands out pairing codes through `auth/pairing.json`,
 * so no control endpoint is needed and nothing is exposed over the network.
 */
export function register(program: Command, ctx: TokenCommandContext, out: (line: string) => void = console.log): void {
  const store = () => new TokenStore(ctx.paths.tokensFile, { defaultTtlDays: ctx.config.server.tokenTtlDays });
  const token = program.command("token").description("Manage bearer tokens, OAuth pairing codes and the audit log for the HTTP server");

  token
    .command("create <name>")
    .description("Create a bearer token (printed once)")
    .option("--scopes <list>", "comma-separated: tasks, vault:read, vault:write, admin", "tasks")
    .option("--ttl-days <n>", "lifetime in days, 0 = never expires", (v) => parseIntOption(v, "--ttl-days"))
    .option("--out <file>", "write the token and client config to this file (mode 600) instead of printing them")
    .action((name: string, opts: { scopes: string; ttlDays?: number; out?: string }) => {
      const { token: secret, info } = store().create({ name, scopes: parseScopes(opts.scopes), ttlDays: opts.ttlDays });
      out(`Created token "${info.name}" (id ${info.id}, scopes ${info.scopes.join(",")}, expires ${info.expiresAt ?? "never"}).`);
      const snippets = clientSnippets(`${serverBaseUrl(ctx.config)}/mcp`, secret);
      if (opts.out) {
        writeFileAtomic(opts.out, `${secret}\n\n${snippets}\n`, 0o600);
        out(`The token and client config are in ${opts.out} (mode 600). Only its hash is stored, so keep that file until the client is set up, then delete it.`);
        return;
      }
      out("Copy it now; only its hash is stored and it cannot be shown again. Treat it like a password: paste it only into the client's settings, never into a chat, issue or log.\n");
      out(`  ${secret}\n`);
      out(snippets);
    });

  token
    .command("list")
    .description("List tokens (never shows secrets)")
    .option("--json", "machine-readable output")
    .action((opts: { json?: boolean }) => {
      const tokens = store().list();
      if (opts.json) return out(JSON.stringify(tokens, null, 2));
      if (tokens.length === 0) return out("No tokens. Create one with: penny-cua token create <name>");
      out(table([["ID", "NAME", "KIND", "SCOPES", "STATUS", "EXPIRES", "LAST USED", "LAST IP"], ...tokens.map((t) => [t.id, t.name, t.kind, t.scopes.join(","), status(t), t.expiresAt ?? "never", t.lastUsedAt ?? "-", t.lastIp ?? "-"])]));
    });

  token
    .command("revoke <id-or-name>")
    .description("Revoke a token by id or every active token with that name")
    .action((idOrName: string) => {
      const revoked = store().revoke(idOrName);
      out(`Revoked ${revoked.length} token(s): ${revoked.map((t) => t.id).join(", ")}`);
    });

  token
    .command("rotate <id-or-name>")
    .description("Issue a replacement token; the old one keeps working for a grace period")
    .option("--grace-sec <n>", "seconds the old token stays valid", (v) => parseIntOption(v, "--grace-sec"), 3600)
    .option("--ttl-days <n>", "lifetime of the new token in days", (v) => parseIntOption(v, "--ttl-days"))
    .action((idOrName: string, opts: { graceSec: number; ttlDays?: number }) => {
      const rotated = store().rotate(idOrName, { graceSec: opts.graceSec, ttlDays: opts.ttlDays });
      out(`Rotated "${rotated.info.name}": old token ${rotated.previous.id} stays valid for ${opts.graceSec}s.`);
      out("New token (shown once):\n");
      out(`  ${rotated.token}\n`);
    });

  token
    .command("pair")
    .description("Print a one-time pairing code for the OAuth connect flow (Claude custom connectors, etc.)")
    .option("--scopes <list>", "scopes the paired client receives", "tasks")
    .option("--ttl-sec <n>", "code lifetime in seconds", (v) => parseIntOption(v, "--ttl-sec"))
    .action((opts: { scopes: string; ttlSec?: number }) => {
      const pairing = new PairingStore(join(ctx.paths.authDir, "pairing.json"), { ttlSec: ctx.config.server.oauth.pairingCodeTtlSec });
      const { code, expiresAt } = pairing.create(parseScopes(opts.scopes), opts.ttlSec);
      if (!ctx.config.server.oauth.enabled) out("Warning: server.oauth.enabled is false in your config; enable it and restart the daemon for pairing to work.\n");
      out(`Pairing code: ${code}   (single use, expires ${expiresAt})`);
      out(`Add the connector with URL ${serverBaseUrl(ctx.config)}/mcp, then enter this code when the browser asks for it.`);
    });

  token
    .command("audit")
    .description("Show recent audit log entries")
    .option("--tail <n>", "number of entries", (v) => parseIntOption(v, "--tail"), 50)
    .action((opts: { tail: number }) => {
      const records = new AuditLog(ctx.paths.auditLog).tail(opts.tail);
      if (records.length === 0) return out("Audit log is empty.");
      for (const r of records) out(JSON.stringify(r));
    });
}
