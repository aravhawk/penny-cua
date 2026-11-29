import { relative, resolve, isAbsolute } from "node:path";
import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { AgentConfig } from "../../config/schema.js";

export interface PermissionContext {
  policy: AgentConfig["permissions"];
  /** Names of MCP servers handed to the agent (penny, agent-browser, ...): their tools are always allowed. */
  mcpServerNames: readonly string[];
  /** Writes inside this directory are tolerated under allow-computer-use. */
  taskDir: string;
}

export interface PermissionDecision {
  allow: boolean;
  reason: string;
  response: RequestPermissionResponse;
}

const READ_ONLY_KINDS = new Set(["read", "search", "think", "fetch"]);
const WRITE_KINDS = new Set(["edit", "delete", "move"]);

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

function mentionsServer(text: string, servers: readonly string[]): boolean {
  const haystack = `_${normalize(text)}_`;
  return servers.some((s) => haystack.includes(`_${normalize(s)}_`));
}

function startsWithServer(text: string, servers: readonly string[]): boolean {
  const label = `${normalize(text)}_`.replace(/^_+/, "");
  return servers.some((s) => label.startsWith(`${normalize(s)}_`) || label.startsWith(`mcp_${normalize(s)}_`));
}

function insideDir(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(dir, path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function pickOption(options: readonly PermissionOption[], allow: boolean): PermissionOption | undefined {
  const order = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of order) {
    const option = options.find((o) => o.kind === kind);
    if (option) return option;
  }
  return undefined;
}

function classify(ctx: PermissionContext, req: RequestPermissionRequest): { allow: boolean; reason: string } {
  if (ctx.policy === "allow-all") return { allow: true, reason: "policy allow-all" };
  if (ctx.policy === "deny-all") return { allow: false, reason: "policy deny-all" };
  const { toolCall } = req;
  const label = [toolCall.name, toolCall.title].filter((x): x is string => typeof x === "string" && x.length > 0).join(" ");
  const kind = toolCall.kind ?? "other";
  const isMcp = kind === "execute" ? startsWithServer(label, ctx.mcpServerNames) : mentionsServer(label, ctx.mcpServerNames);
  if (isMcp) return { allow: true, reason: "computer-use MCP tool" };
  if (READ_ONLY_KINDS.has(kind)) return { allow: true, reason: `read-only tool (${kind})` };
  if (WRITE_KINDS.has(kind)) {
    const locations = toolCall.locations ?? [];
    if (locations.length > 0 && locations.every((l) => insideDir(ctx.taskDir, l.path))) {
      return { allow: true, reason: "write inside the task directory" };
    }
    return { allow: false, reason: `${kind} outside the task directory` };
  }
  return { allow: false, reason: `${kind} tools are not allowed (${label || "unnamed"})` };
}

/** Decide an ACP `session/request_permission` request according to the agent's permission policy. */
export function decidePermission(ctx: PermissionContext, req: RequestPermissionRequest): PermissionDecision {
  const { allow, reason } = classify(ctx, req);
  const option = pickOption(req.options, allow);
  if (!option) return { allow: false, reason: `${reason}; no matching option offered`, response: { outcome: { outcome: "cancelled" } } };
  return { allow, reason, response: { outcome: { outcome: "selected", optionId: option.optionId } } };
}
