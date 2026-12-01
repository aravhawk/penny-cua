import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  FIELD_NAME_PATTERN,
  isTerminal,
  type ArtifactRef,
  type Engine,
  type Redactor,
  type SecretKind,
  type SecretPreview,
  type Task,
  type TaskEvent,
  type TaskSpec,
  type TaskStatus,
  type Vault,
} from "../types.js";
import { InvalidInputError, NotFoundError, PennyError, errorMessage } from "../util/errors.js";
import { VaultError } from "../vault/errors.js";
import { PUBLIC_FIELDS } from "../vault/hints.js";
import { isHostname, normalizeSite } from "../vault/site.js";
import type { Logger } from "../util/logger.js";
import { describeText, type AuditLog, type AuditOutcome } from "./auth/audit.js";
import { hasScope } from "./auth/tokens.js";
import { truncate } from "../util/text.js";
import { VERSION } from "../version.js";

/** The authenticated caller a per-request MCP server acts for. */
interface Principal {
  /** Token id (or "local" for stdio). */
  id: string;
  /** Client name; stored as `Task.clientId` and used for ownership checks. */
  name: string;
  scopes: readonly string[];
}

export interface McpDeps {
  engine: Engine;
  vault?: Vault;
  /** The daemon's shared redactor (also used by the logger). Vault values passed to the vault tools are registered with it. */
  redactor?: Redactor;
  audit?: AuditLog;
  logger: Logger;
  principal: Principal;
  ip?: string;
  requestId?: string;
  /** Upper bound for any long-poll (start_task wait, wait_task). Keep it under proxy idle timeouts (Cloudflare: 100 s). */
  waitCapSec?: number;
}

export const DEFAULT_WAIT_CAP_SEC = 90;
const TEXT_ARTIFACT_CAP = 32 * 1024;
const TOTAL_INLINE_CAP = 128 * 1024;
const IMAGE_CAP = 1024 * 1024;
const MAX_INLINE_IMAGES = 4;
const RESOURCE_BLOB_CAP = 8 * 1024 * 1024;
const EVENT_TEXT_CAP = 500;
const EVENT_IDLE_MS = 150;

const INSTRUCTIONS = [
  "penny-cua runs browser/desktop tasks on a real computer using a cheap agent.",
  "Workflow: start_task (optionally with wait=60 to long-poll in the same call) -> if status is waiting_input answer the pending question with answer_question -> read result from get_task/wait_task -> get_artifacts for screenshots/files.",
  "Prefer wait_task over polling get_task. Tasks can take minutes; a wait that times out just returns the current state, call it again.",
  "Never send passwords or card numbers in prompts: store passwords in the vault (penny-cua vault add on the host, or vault_add/vault_update with generate so the value never passes through you) and refer to them by label. Cards are never stored; payments go through Link.",
].join(" ");

const statusEnum = z.enum(["queued", "running", "waiting_input", "succeeded", "failed", "cancelled", "timed_out", "budget_exceeded", "step_limit"]);
const taskId = z.string().min(1).max(64).describe("Task id returned by start_task.");

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Compact, LLM-oriented view of a task. A pending question is surfaced first so callers cannot miss it. */
function taskView(task: Task, opts: { includePrompt?: boolean } = {}): Record<string, unknown> {
  const q = task.pendingQuestion && !task.pendingQuestion.answeredAt ? task.pendingQuestion : undefined;
  const next = q
    ? "A human decision is needed: call answer_question with this question_id."
    : isTerminal(task.status)
      ? task.result?.artifactIds.length
        ? "Finished. Call get_artifacts for screenshots/files."
        : "Finished."
      : "Still in progress: call wait_task to block until it finishes or needs input.";
  return {
    ...(q
      ? {
          needs_answer: {
            question_id: q.id,
            kind: q.kind,
            prompt: q.prompt,
            ...(q.options ? { options: q.options } : {}),
            ...(q.payment ? { payment: q.payment } : {}),
            ...(q.screenshotArtifactId ? { screenshot_artifact_id: q.screenshotArtifactId } : {}),
            expires_at: q.expiresAt,
          },
        }
      : {}),
    id: task.id,
    status: task.status,
    next,
    ...(opts.includePrompt ? { prompt: truncate(task.spec.prompt, 400) } : {}),
    ...(task.result ? { result: task.result } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.lastActivity ? { last_activity: task.lastActivity } : {}),
    usage: { steps: task.usage.steps, turns: task.usage.turns, actions: task.usage.actions, models: task.usage.models, vision_calls: task.usage.visionCalls, escalations: task.usage.escalations, cost_usd: task.usage.costUsd, cost_source: task.usage.costSource, total_tokens: task.usage.totalTokens, input_tokens: task.usage.inputTokens, cached_tokens: task.usage.cachedTokens, output_tokens: task.usage.outputTokens },
    agent: task.agent,
    created_at: task.createdAt,
    ...(task.startedAt ? { started_at: task.startedAt } : {}),
    ...(task.finishedAt ? { finished_at: task.finishedAt } : {}),
    ...(task.notBefore ? { not_before: task.notBefore } : {}),
  };
}

function eventView(e: TaskEvent): Record<string, unknown> {
  return JSON.parse(JSON.stringify(e, (_k, v: unknown) => (typeof v === "string" ? truncate(v, EVENT_TEXT_CAP) : v))) as Record<string, unknown>;
}

async function collectEvents(engine: Engine, id: string, afterSeq: number | undefined, limit: number): Promise<TaskEvent[]> {
  const ac = new AbortController();
  const it = engine.events(id, { afterSeq, signal: ac.signal })[Symbol.asyncIterator]();
  const out: TaskEvent[] = [];
  try {
    while (out.length < 5000) {
      const next = it.next();
      next.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<"idle">((resolve) => {
        timer = setTimeout(() => resolve("idle"), EVENT_IDLE_MS);
      });
      const res = await Promise.race([next, idle]);
      clearTimeout(timer);
      if (res === "idle" || res.done) break;
      out.push(res.value);
    }
  } finally {
    ac.abort();
    await it.return?.(undefined)?.catch(() => undefined);
  }
  return out.slice(-limit);
}

function artifactUri(taskIdValue: string, artifactId: string): string {
  return `penny://tasks/${taskIdValue}/artifacts/${artifactId}`;
}

function isTextual(ref: ArtifactRef): boolean {
  return ref.mime.startsWith("text/") || ref.mime === "application/json" || ref.mime.endsWith("+json");
}

const VAULT_LOCKED =
  "the vault is locked and the server cannot open it. On the host, give the service a way to unlock it (PENNY_CUA_VAULT_PASSPHRASE or PENNY_CUA_VAULT_PASSPHRASE_FILE in service.env, the OS keychain, or a key file); penny-cua doctor shows what is missing";

/** Opens the vault without prompting (environment, keychain or key file), the way the daemon's identity tools do. */
async function ensureUnlocked(vault: Vault): Promise<void> {
  if (vault.unlocked) return;
  try {
    await vault.unlock?.();
  } catch (err) {
    if (err instanceof VaultError && ["locked", "bad_credentials", "keychain_unavailable"].includes(err.reason)) throw new PennyError(VAULT_LOCKED, "vault_locked", 423);
    throw err;
  }
  if (!vault.unlocked) throw new PennyError(VAULT_LOCKED, "vault_locked", 423);
}

const SECRET_KINDS = ["login", "totp", "api_key", "note", "generic"] as const satisfies readonly SecretKind[];
/** Fields that hold one-time-code seeds: they come from the site, so they are never generated. */
const SEED_FIELDS: ReadonlySet<string> = new Set(["totp", "seed"]);
const MAX_LIST = 200;
/** C0/C1 control characters and bidi overrides: refused in labels and tags so they cannot spoof `vault list` output. */
const UNSAFE_TEXT = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;

const kindSchema = z.enum(SECRET_KINDS);
const secretIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a vault id such as sec_k3j9x0a1b2c3")
  .describe("Vault entry id from vault_list, e.g. sec_k3j9x0a1b2c3.");
const fieldNameSchema = z.string().regex(FIELD_NAME_PATTERN, "field names are lowercase letters, digits and _, starting with a letter (max 64)");
const fieldsSchema = z
  .record(fieldNameSchema, z.string().min(1).max(8192))
  .refine((f) => Object.keys(f).length <= 32, "at most 32 fields");
const plainText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => v.trim().length > 0, "must not be blank")
    .refine((v) => !UNSAFE_TEXT.test(v), "must not contain control characters");
const siteSchema = z.string().max(253);
const tagsSchema = z.array(plainText(40)).max(20);
const generateSchema = z
  .object({
    field: fieldNameSchema.optional().describe('Field to fill with the generated value. Default "password".'),
    length: z.number().int().min(8).max(128).optional().describe("Default 24."),
    symbols: z.boolean().optional().describe("Include symbols (default true). Set false if the site rejects them."),
  })
  .describe("Generate a strong random value on the server for one field. The value is stored, never returned, so it does not pass through you.");

interface GenerateArgs {
  field?: string;
  length?: number;
  symbols?: boolean;
}

/** Validates a site the caller supplies and reduces it to a hostname. Never echoes the raw input. */
function parseSite(raw: string): string {
  const invalid = new InvalidInputError("Invalid site: expected a hostname such as github.com (or a URL on it)");
  if (UNSAFE_TEXT.test(raw) || /\s|@/.test(raw.trim())) throw invalid;
  let host: string;
  try {
    host = normalizeSite(raw);
  } catch {
    throw invalid;
  }
  if (!isHostname(host)) throw invalid;
  return host;
}

const sameLabel = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const vaultQueues = new WeakMap<Vault, Promise<unknown>>();
/** Runs vault writes one at a time per vault, so a check-then-write (conflicts, overwrite rules) cannot interleave. */
function exclusive<T>(vault: Vault, fn: () => Promise<T>): Promise<T> {
  const next = (vaultQueues.get(vault) ?? Promise.resolve()).then(fn, fn);
  vaultQueues.set(vault, next.catch(() => undefined));
  return next;
}

function vaultNotFound(id: string): VaultError {
  return new VaultError(`Secret ${id} not found`, "not_found", 404);
}

function toolError(err: unknown, requestId: string | undefined, logger: Logger, redact: (text: string) => string): { result: CallToolResult; outcome: AuditOutcome; code: string } {
  if (err instanceof PennyError) {
    const outcome: AuditOutcome = err.code === "forbidden" ? "denied" : "error";
    return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: err.code, message: redact(err.message) } }) }] }, outcome, code: err.code };
  }
  logger.error("mcp tool failed", { requestId, error: errorMessage(err) });
  const message = `internal error${requestId ? ` (request ${requestId})` : ""}`;
  return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "internal", message } }) }] }, outcome: "error", code: "internal" };
}

/**
 * Build an MCP server bound to one authenticated principal. Tools the principal's scopes do not
 * allow are not registered at all, so they neither appear in `tools/list` nor consume the caller's context.
 */
export function createMcpServer(deps: McpDeps): McpServer {
  const { engine, vault, principal, logger, redactor } = deps;
  const redact = (text: string): string => (redactor ? redactor.redact(text) : text);
  const waitCap = deps.waitCapSec ?? DEFAULT_WAIT_CAP_SEC;
  const server = new McpServer({ name: "penny-cua", version: VERSION }, { instructions: INSTRUCTIONS });
  const isAdmin = hasScope(principal.scopes, "admin");

  type Note = (m: { taskId?: string; detail?: string }) => void;
  const guarded =
    <A>(action: string, fn: (args: A, note: Note) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      const meta: { taskId?: string; detail?: string } = {};
      const rawId = (args as Record<string, unknown> | undefined)?.["task_id"];
      if (typeof rawId === "string") meta.taskId = rawId;
      const finish = (outcome: AuditOutcome, extra?: string) =>
        deps.audit?.record({ client: principal.name, ip: deps.ip, action, outcome, requestId: deps.requestId, taskId: meta.taskId, detail: extra ?? meta.detail });
      try {
        const result = await fn(args, (m) => Object.assign(meta, m));
        finish("ok");
        return result;
      } catch (err) {
        const mapped = toolError(err, deps.requestId, logger, redact);
        finish(mapped.outcome, mapped.code);
        return mapped.result;
      }
    };

  const loadTask = async (id: string): Promise<Task> => {
    const task = await engine.getTask(id);
    if (!task || !(isAdmin || task.clientId === principal.name)) throw new NotFoundError(`task ${id}`);
    return task;
  };

  if (hasScope(principal.scopes, "tasks")) {
    registerTaskTools();
    registerResources();
  }
  if (vault) registerVaultTools(vault);

  return server;

  /**
   * Credential management for the calling agent. Every tool returns previews (ids, labels, field names,
   * masked hints), never a stored value. Values the caller sends are registered with the daemon's
   * redactor before the vault sees them, so logs and error messages are scrubbed of them.
   */
  function registerVaultTools(v: Vault): void {
    const conceal = (fields: Record<string, string>): void => {
      for (const [name, value] of Object.entries(fields)) if (!PUBLIC_FIELDS.has(name)) redactor?.add(value);
    };
    const generateInto = (fields: Record<string, string>, gen: GenerateArgs): string => {
      const field = gen.field ?? "password";
      if (SEED_FIELDS.has(field)) throw new InvalidInputError(`Field "${field}" holds a one-time-code seed from the site; it cannot be generated`);
      if (PUBLIC_FIELDS.has(field)) throw new InvalidInputError(`Field "${field}" is not secret; only secret fields (password, key, ...) can be generated`);
      if (field in fields) throw new InvalidInputError(`Field "${field}" is both given in fields and generated; pick one`);
      const value = v.generate({ ...(gen.length === undefined ? {} : { length: gen.length }), ...(gen.symbols === undefined ? {} : { symbols: gen.symbols }) });
      redactor?.add(value);
      fields[field] = value;
      return field;
    };

    if (hasScope(principal.scopes, "vault:read")) {
      server.registerTool(
        "vault_list",
        {
          title: "List vault entries",
          description:
            "List stored credentials as previews: id, kind, label, site, field names, masked hints (e.g. username a***@example.com), tags and timestamps. Secret values are never returned. Use the label/site in task prompts so the agent can sign in with them.",
          inputSchema: {
            query: z.string().max(100).optional().describe("Substring match on label/site/tags."),
            kind: kindSchema.optional(),
            site: siteSchema.optional().describe("Hostname, e.g. github.com. Also matches entries saved for a parent domain."),
          },
          annotations: { readOnlyHint: true },
        },
        guarded("vault_list", async (args: { query?: string; kind?: SecretKind; site?: string }) => {
          await ensureUnlocked(v);
          const filter = { ...(args.query ? { query: args.query } : {}), ...(args.kind ? { kind: args.kind } : {}), ...(args.site ? { site: parseSite(args.site) } : {}) };
          const entries = (await v.list(filter)).filter((p) => p.kind !== "card");
          return json({ count: entries.length, ...(entries.length > MAX_LIST ? { truncated: true } : {}), entries: entries.slice(0, MAX_LIST) });
        }),
      );
      server.registerTool(
        "vault_show",
        {
          title: "Show a vault entry",
          description: "One stored credential's preview by id: kind, label, site, field names, masked hints, tags and timestamps. Never returns a secret value.",
          inputSchema: { id: secretIdSchema },
          annotations: { readOnlyHint: true },
        },
        guarded("vault_show", async (args: { id: string }, note) => {
          await ensureUnlocked(v);
          note({ detail: `vault:${args.id}` });
          const entry = await v.preview(args.id);
          if (!entry || entry.kind === "card") throw vaultNotFound(args.id);
          return json({ entry });
        }),
      );
    }

    if (!hasScope(principal.scopes, "vault:write")) return;

    server.registerTool(
      "vault_add",
      {
        title: "Add a vault entry",
        description: [
          "Store a credential in the local encrypted vault. Kinds and their fields: login (username, password, url, totp), totp (seed, issuer, account), api_key (key, service), note (text), generic (any field names). Cards are never stored.",
          "Prefer generate (e.g. {\"field\": \"password\"}) for new passwords: the server creates and stores the value and it never passes through you. Any value you send in fields travels through you and your conversation log, so for existing secrets prefer asking the user to run `penny-cua vault add` on the host.",
          "Fails with vault_conflict if an entry of the same kind, label and site exists; pass overwrite: true to replace that entry (same id, all its fields replaced), or edit it with vault_update. Returns a preview, never a value.",
        ].join(" "),
        inputSchema: {
          kind: kindSchema,
          label: plainText(100),
          site: siteSchema.optional().describe("Hostname the secret applies to, e.g. github.com. Logins only fill on this site or its subdomains."),
          fields: fieldsSchema.optional().describe("Field values by name, e.g. {\"username\": \"...\", \"password\": \"...\"}."),
          tags: tagsSchema.optional(),
          generate: generateSchema.optional(),
          overwrite: z.boolean().optional().describe("Replace an existing entry with the same kind, label and site instead of failing."),
        },
      },
      guarded(
        "vault_add",
        async (
          args: { kind: SecretKind; label: string; site?: string; fields?: Record<string, string>; tags?: string[]; generate?: GenerateArgs; overwrite?: boolean },
          note,
        ) => {
          const fields = { ...args.fields };
          conceal(fields);
          await ensureUnlocked(v);
          const site = args.site?.trim() ? parseSite(args.site) : undefined;
          const label = args.label.trim();
          return exclusive(v, async () => {
            const generated = args.generate ? generateInto(fields, args.generate) : undefined;
            if (Object.keys(fields).length === 0) throw new InvalidInputError("Pass fields, generate, or both");
            const extra = generated ? { generated: [generated] } : {};
            const matches = (await v.list({ kind: args.kind })).filter((p) => sameLabel(p.label, label) && (p.site ?? undefined) === site);
            if (matches.length === 0) {
              const added = await v.add({ kind: args.kind, label, ...(site ? { site } : {}), fields, ...(args.tags ? { tags: args.tags } : {}) });
              note({ detail: `vault:${added.id} kind=${added.kind} fields=${added.fields.join(",")}` });
              return json({ added, ...extra });
            }
            const ids = matches.map((p) => p.id).join(", ");
            const what = `A ${args.kind} entry labelled "${label}"${site ? ` for ${site}` : ""} already exists (${ids})`;
            if (!args.overwrite) throw new VaultError(`${what}. Pass overwrite: true to replace it, or change it with vault_update.`, "conflict", 409);
            if (matches.length > 1) throw new VaultError(`${what}: several match, so overwrite cannot pick one. Change one by id with vault_update.`, "conflict", 409);
            const target = matches[0] as SecretPreview;
            const cleared = Object.fromEntries(target.fields.filter((f) => !(f in fields)).map((f) => [f, ""]));
            const replaced = await v.update(target.id, { label, site: site ?? "", fields: { ...cleared, ...fields }, tags: args.tags ?? [] });
            note({ detail: `vault:${replaced.id} kind=${replaced.kind} replaced fields=${replaced.fields.join(",")}` });
            return json({ replaced, ...extra });
          });
        },
      ),
    );

    server.registerTool(
      "vault_update",
      {
        title: "Update a vault entry",
        description: [
          "Change a stored credential by id: label, site, tags and fields. The kind cannot change (add a new entry and remove the old one).",
          "fields adds new fields; changing a field that already has a value fails with vault_conflict unless overwrite: true. remove_fields deletes named fields. replace_fields: true makes fields (plus any generated one) the complete field set and drops the rest.",
          "generate rotates or adds a secret field with a server-made value that never passes through you (rotating an existing field needs overwrite: true). An entry must keep its required field (login: password or totp; totp: seed; api_key: key; note: text). Returns a preview, never a value.",
        ].join(" "),
        inputSchema: {
          id: secretIdSchema,
          label: plainText(100).optional(),
          site: siteSchema.optional().describe('New hostname, or "" to remove the site.'),
          tags: tagsSchema.optional().describe("Replaces the tag list."),
          fields: fieldsSchema.optional().describe("Field values to set, by name."),
          remove_fields: z.array(fieldNameSchema).max(32).optional().describe("Field names to delete."),
          generate: generateSchema.optional(),
          overwrite: z.boolean().optional().describe("Allow fields/generate to replace values that already exist."),
          replace_fields: z.boolean().optional().describe("Drop every field not given in fields/generate."),
        },
        annotations: { destructiveHint: true },
      },
      guarded(
        "vault_update",
        async (
          args: {
            id: string;
            label?: string;
            site?: string;
            tags?: string[];
            fields?: Record<string, string>;
            remove_fields?: string[];
            generate?: GenerateArgs;
            overwrite?: boolean;
            replace_fields?: boolean;
          },
          note,
        ) => {
          const fields = { ...args.fields };
          conceal(fields);
          const remove = [...new Set(args.remove_fields ?? [])];
          const both = remove.filter((f) => f in fields || f === (args.generate ? (args.generate.field ?? "password") : undefined));
          if (both.length > 0) throw new InvalidInputError(`Fields both set and removed: ${both.join(", ")}`);
          if (args.replace_fields && remove.length > 0) throw new InvalidInputError("replace_fields already drops every field not listed; do not combine it with remove_fields");
          if (args.replace_fields && Object.keys(fields).length === 0 && !args.generate) throw new InvalidInputError("replace_fields needs the new fields (fields and/or generate)");
          const site = args.site === undefined ? undefined : args.site.trim() === "" ? "" : parseSite(args.site);
          const label = args.label?.trim();
          if (!label && site === undefined && !args.tags && Object.keys(fields).length === 0 && remove.length === 0 && !args.generate) {
            throw new InvalidInputError("Nothing to update: pass label, site, tags, fields, remove_fields or generate");
          }
          await ensureUnlocked(v);
          return exclusive(v, async () => {
            const current = await v.preview(args.id);
            if (!current) throw vaultNotFound(args.id);
            if (current.kind === "card") {
              throw new VaultError("That entry is a saved card. penny-cua no longer stores card numbers; delete it with vault_remove.", "cards_not_stored", 409);
            }
            const existing = new Set(current.fields);
            const absent = remove.filter((f) => !existing.has(f));
            if (absent.length > 0) throw new VaultError(`"${current.label}" has no field ${absent.join(", ")} (its fields: ${current.fields.join(", ")})`, "not_found", 404);
            const generated = args.generate ? generateInto(fields, args.generate) : undefined;
            const clobbered = Object.keys(fields).filter((f) => existing.has(f));
            if (clobbered.length > 0 && !args.overwrite && !args.replace_fields) {
              throw new VaultError(`"${current.label}" already has ${clobbered.join(", ")}. Pass overwrite: true to replace ${clobbered.length === 1 ? "it" : "them"}.`, "conflict", 409);
            }
            const dropped = args.replace_fields ? current.fields.filter((f) => !(f in fields)) : remove;
            const patchFields = { ...Object.fromEntries(dropped.map((f) => [f, ""])), ...fields };
            const updated = await v.update(current.id, {
              ...(label ? { label } : {}),
              ...(site === undefined ? {} : { site }),
              ...(args.tags ? { tags: args.tags } : {}),
              ...(Object.keys(patchFields).length > 0 ? { fields: patchFields } : {}),
            });
            const set = Object.keys(fields);
            note({ detail: `vault:${updated.id}${set.length ? ` set=${set.join(",")}` : ""}${dropped.length ? ` removed=${dropped.join(",")}` : ""}` });
            return json({ updated, fields_set: set, fields_removed: dropped, ...(generated ? { generated: [generated] } : {}) });
          });
        },
      ),
    );

    server.registerTool(
      "vault_remove",
      {
        title: "Remove a vault entry",
        description:
          "Permanently delete a stored credential by id (from vault_list). Returns removed: true with the deleted entry's kind and label, or removed: false when no entry has that id (nothing is changed, so retrying is safe).",
        inputSchema: { id: secretIdSchema },
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      guarded("vault_remove", async (args: { id: string }, note) => {
        await ensureUnlocked(v);
        note({ detail: `vault:${args.id}` });
        return exclusive(v, async () => {
          const entry = await v.preview(args.id);
          if (!entry) return json({ removed: false, id: args.id, reason: "not_found" });
          const removed = await v.remove(args.id);
          return json(removed ? { removed, id: args.id, kind: entry.kind, label: entry.label } : { removed, id: args.id, reason: "not_found" });
        });
      }),
    );
  }

  function registerTaskTools(): void {
    server.registerTool(
      "start_task",
      {
        title: "Start a computer-use task",
        description:
          "Hand a browser/desktop job to a cheap computer-use agent. Describe the goal and the success criteria in prompt; refer to stored credentials by vault label, never include secrets. Returns immediately with a task id (status queued/running) unless wait is set. Set wait (seconds, up to the cap) to long-poll in the same call: the call returns early if the task finishes or asks you a question. The agent may pause with a question (status waiting_input): answer it with answer_question.",
        inputSchema: {
          prompt: z.string().min(1).max(20_000).describe("What to do and what to return."),
          startUrl: z.url().max(2048).optional().describe("Page to open first."),
          profile: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe("Persistent browser profile (keeps logins/cookies). Default: \"default\"."),
          maxSteps: z.number().int().min(1).max(1000).optional(),
          timeoutSec: z.number().int().min(10).max(86_400).optional(),
          budgetUsd: z.number().positive().max(1000).optional().describe("Abort with budget_exceeded above this cost."),
          outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema the final result.data should satisfy."),
          callbackUrl: z.url().max(2048).optional().describe("Webhook POSTed when the task finishes or needs input."),
          headless: z.boolean().optional(),
          allowedDomains: z.array(z.string().max(253)).max(50).optional().describe("Restrict navigation to these domains."),
          resumeFrom: z.string().max(64).optional().describe("Task id whose session this task continues."),
          scheduleHint: z.enum(["now", "off_peak"]).optional().describe("off_peak defers the start to a cheaper provider window when the daemon allows it."),
          wait: z.number().min(0).max(waitCap).optional().describe(`Seconds to long-poll for completion or a question (max ${waitCap}).`),
        },
      },
      guarded("start_task", async (args: { prompt: string; wait?: number } & Omit<TaskSpec, "prompt">, note) => {
        const { wait, ...rest } = args;
        if (rest.resumeFrom) await loadTask(rest.resumeFrom);
        const task = await engine.startTask(rest, { clientId: principal.name });
        note({ taskId: task.id, detail: describeText(args.prompt) });
        if (!wait) return json(taskView(task));
        return json(taskView(await engine.waitTask(task.id, { timeoutMs: wait * 1000, until: "done_or_question" })));
      }),
    );

    server.registerTool(
      "get_task",
      {
        title: "Get task status",
        description: "Current status, result, usage and any pending question of a task. Cheap, non-blocking. To wait for progress use wait_task instead of calling this in a loop.",
        inputSchema: {
          task_id: taskId,
          include_events: z.boolean().optional().describe("Include recent agent events (messages, tool calls)."),
          after_seq: z.number().int().min(0).optional().describe("With include_events: only events after this seq."),
          event_limit: z.number().int().min(1).max(200).optional().describe("Max events returned (default 25, newest)."),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("get_task", async (args: { task_id: string; include_events?: boolean; after_seq?: number; event_limit?: number }) => {
        const task = await loadTask(args.task_id);
        const view = taskView(task, { includePrompt: true });
        if (!args.include_events) return json(view);
        const events = await collectEvents(engine, task.id, args.after_seq, args.event_limit ?? 25);
        return json({ ...view, events: events.map(eventView) });
      }),
    );

    server.registerTool(
      "wait_task",
      {
        title: "Wait for a task",
        description: `Block until the task finishes (until=done) or finishes/asks a question (until=done_or_question, default), for at most timeout_sec (max ${waitCap}). Use this instead of polling get_task. On timeout it returns the current state, not an error: call it again.`,
        inputSchema: {
          task_id: taskId,
          timeout_sec: z.number().min(1).max(waitCap).optional().describe(`Default ${Math.min(60, waitCap)}.`),
          until: z.enum(["done", "done_or_question"]).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("wait_task", async (args: { task_id: string; timeout_sec?: number; until?: "done" | "done_or_question" }) => {
        await loadTask(args.task_id);
        const task = await engine.waitTask(args.task_id, { timeoutMs: (args.timeout_sec ?? Math.min(60, waitCap)) * 1000, until: args.until ?? "done_or_question" });
        return json(taskView(task, { includePrompt: true }));
      }),
    );

    server.registerTool(
      "send_message",
      {
        title: "Send a message to a running task",
        description: "Steer a running task: the text is delivered to the computer-use agent as an extra instruction (for example a correction or missing detail). To answer a question the task asked, use answer_question instead.",
        inputSchema: { task_id: taskId, text: z.string().min(1).max(4000) },
      },
      guarded("send_message", async (args: { task_id: string; text: string }, note) => {
        const task = await loadTask(args.task_id);
        if (isTerminal(task.status)) throw new PennyError(`task is already ${task.status}`, "conflict", 409);
        note({ detail: describeText(args.text) });
        await engine.sendMessage(task.id, args.text, { clientId: principal.name });
        return json({ ok: true });
      }),
    );

    server.registerTool(
      "cancel_task",
      {
        title: "Cancel a task",
        description: "Stop a queued or running task. Safe to call on a finished task (returns its final state).",
        inputSchema: { task_id: taskId, reason: z.string().max(200).optional() },
        annotations: { destructiveHint: true },
      },
      guarded("cancel_task", async (args: { task_id: string; reason?: string }) => {
        await loadTask(args.task_id);
        return json(taskView(await engine.cancelTask(args.task_id, args.reason)));
      }),
    );

    server.registerTool(
      "list_tasks",
      {
        title: "List tasks",
        description: "Recent tasks (newest first) with status and cost. Use get_task for details.",
        inputSchema: {
          status: z.array(statusEnum).max(9).optional().describe("Only these statuses."),
          limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("list_tasks", async (args: { status?: TaskStatus[]; limit?: number }) => {
        const tasks = await engine.listTasks({ status: args.status, limit: args.limit ?? 20, ...(isAdmin ? {} : { clientId: principal.name }) });
        return json({
          count: tasks.length,
          tasks: tasks.map((t) => ({
            id: t.id,
            status: t.status,
            prompt: truncate(t.spec.prompt, 80),
            created_at: t.createdAt,
            cost_usd: t.usage.costUsd,
            ...(t.pendingQuestion && !t.pendingQuestion.answeredAt ? { needs_answer: true } : {}),
          })),
        });
      }),
    );

    server.registerTool(
      "get_artifacts",
      {
        title: "Get task artifacts",
        description: `List a task's artifacts (screenshots, files, extracted data). With include_data, small text/JSON artifacts (<=${TEXT_ARTIFACT_CAP / 1024} KB) are inlined, small screenshots (<=1 MB, max ${MAX_INLINE_IMAGES}) come back as images, and everything else is metadata plus a resource_uri you can read as an MCP resource.`,
        inputSchema: { task_id: taskId, include_data: z.boolean().optional() },
        annotations: { readOnlyHint: true },
      },
      guarded("get_artifacts", async (args: { task_id: string; include_data?: boolean }) => {
        const task = await loadTask(args.task_id);
        const refs = await engine.listArtifacts(task.id);
        const images: CallToolResult["content"] = [];
        let inlineBudget = TOTAL_INLINE_CAP;
        const entries: Record<string, unknown>[] = [];
        for (const ref of refs) {
          const entry: Record<string, unknown> = { id: ref.id, name: ref.name, kind: ref.kind, mime: ref.mime, bytes: ref.bytes, created_at: ref.createdAt, resource_uri: artifactUri(task.id, ref.id) };
          entries.push(entry);
          if (!args.include_data) continue;
          if (isTextual(ref) && ref.bytes <= TEXT_ARTIFACT_CAP && ref.bytes <= inlineBudget) {
            const { bytes } = await engine.readArtifact(task.id, ref.id);
            entry["text"] = bytes.toString("utf8");
            inlineBudget -= bytes.length;
          } else if (ref.mime.startsWith("image/") && ref.bytes <= IMAGE_CAP && images.length < MAX_INLINE_IMAGES) {
            const { bytes } = await engine.readArtifact(task.id, ref.id);
            images.push({ type: "image", data: bytes.toString("base64"), mimeType: ref.mime });
            entry["image_index"] = images.length - 1;
          }
        }
        return { content: [{ type: "text", text: JSON.stringify({ task_id: task.id, count: entries.length, artifacts: entries }) }, ...images] };
      }),
    );

    server.registerTool(
      "answer_question",
      {
        title: "Answer a task's question",
        description:
          "Answer the pending question shown as needs_answer in a task. value: for code/text the text itself; for choice one of the options; for approval/payment one of approved|denied (a payment is approved in the Link app, never by this answer: approved only re-checks, denied cancels it); for approval-type human steps use done|cannot. Only relay answers a real human gave you; do not guess codes.",
        inputSchema: { task_id: taskId, question_id: z.string().min(1).max(64), value: z.string().min(1).max(2000) },
      },
      guarded("answer_question", async (args: { task_id: string; question_id: string; value: string }) => {
        await loadTask(args.task_id);
        return json(taskView(await engine.answerQuestion(args.task_id, args.question_id, { value: args.value, by: principal.name })));
      }),
    );
  }

  function registerResources(): void {
    server.registerResource(
      "task",
      new ResourceTemplate("penny://tasks/{id}", {
        list: async () => {
          const tasks = await engine.listTasks({ limit: 50, ...(isAdmin ? {} : { clientId: principal.name }) });
          return { resources: tasks.map((t) => ({ uri: `penny://tasks/${t.id}`, name: `task ${t.id}`, description: truncate(t.spec.prompt, 80), mimeType: "application/json" })) };
        },
      }),
      { title: "Task", description: "Task status, result and pending question as JSON.", mimeType: "application/json" },
      async (uri, vars): Promise<ReadResourceResult> => {
        const task = await loadTask(String(vars["id"]));
        return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(taskView(task, { includePrompt: true })) }] };
      },
    );
    server.registerResource(
      "task-artifact",
      new ResourceTemplate("penny://tasks/{id}/artifacts/{artifactId}", { list: undefined }),
      { title: "Task artifact", description: "A single artifact file of a task (text inline, binary as base64)." },
      async (uri, vars): Promise<ReadResourceResult> => {
        const task = await loadTask(String(vars["id"]));
        const { ref, bytes } = await engine.readArtifact(task.id, String(vars["artifactId"]));
        if (bytes.length > RESOURCE_BLOB_CAP) throw new InvalidInputError(`artifact is ${bytes.length} bytes; limit is ${RESOURCE_BLOB_CAP}`);
        return { contents: [isTextual(ref) ? { uri: uri.href, mimeType: ref.mime, text: bytes.toString("utf8") } : { uri: uri.href, mimeType: ref.mime, blob: bytes.toString("base64") }] };
      },
    );
  }
}

/** Serve MCP over stdin/stdout for a local parent process (full trust: all scopes). Logs must go to stderr. */
export async function createStdioServer(opts: Omit<McpDeps, "principal" | "ip" | "requestId">): Promise<{ server: McpServer; close(): Promise<void> }> {
  const server = createMcpServer({ ...opts, principal: { id: "local", name: "stdio", scopes: ["admin"] } });
  await server.connect(new StdioServerTransport());
  return { server, close: () => server.close() };
}
