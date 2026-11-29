import { describe, expect, it } from "vitest";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { decidePermission, type PermissionContext } from "./permissions.js";

const options: RequestPermissionRequest["options"] = [
  { optionId: "ao", name: "Allow once", kind: "allow_once" },
  { optionId: "aa", name: "Always", kind: "allow_always" },
  { optionId: "ro", name: "Reject", kind: "reject_once" },
];
const ctx = (policy: PermissionContext["policy"]): PermissionContext => ({ policy, mcpServerNames: ["penny", "agent-browser", "agent-desktop"], taskDir: "/tasks/t1" });
const req = (toolCall: Partial<RequestPermissionRequest["toolCall"]>, opts = options): RequestPermissionRequest => ({ sessionId: "s", toolCall: { toolCallId: "c", ...toolCall }, options: opts });
const selected = (d: ReturnType<typeof decidePermission>): string | undefined => (d.response.outcome.outcome === "selected" ? d.response.outcome.optionId : undefined);

describe("decidePermission", () => {
  it("allow-computer-use allows MCP tools of the configured servers in common title formats", () => {
    for (const title of ["mcp__penny__ask_human", "penny: ask_human", "agent-browser_click", "Tool: agent_browser.snapshot", "agent-desktop click"]) {
      expect(decidePermission(ctx("allow-computer-use"), req({ title, kind: "other" })).allow, title).toBe(true);
    }
  });

  it("allows read-only kinds and rejects shell and unknown tools", () => {
    const c = ctx("allow-computer-use");
    expect(decidePermission(c, req({ kind: "read", title: "Read file" })).allow).toBe(true);
    expect(decidePermission(c, req({ kind: "search", title: "grep" })).allow).toBe(true);
    const shell = decidePermission(c, req({ kind: "execute", title: "bash: ls" }));
    expect(shell.allow).toBe(false);
    expect(selected(shell)).toBe("ro");
    expect(decidePermission(c, req({ kind: "other", title: "mystery" })).allow).toBe(false);
    expect(decidePermission(c, req({ kind: "other", title: "pennyroyal" })).allow).toBe(false);
    expect(decidePermission(c, req({ kind: "execute", title: "npm run agent-browser install" })).allow).toBe(false);
    expect(decidePermission(c, req({ kind: "execute", title: "mcp__penny__ask_human" })).allow).toBe(true);
    expect(decidePermission(c, req({ kind: "execute", title: "bash -c 'echo agent-browser'" })).allow).toBe(false);
  });

  it("allows edits only inside the task directory", () => {
    const c = ctx("allow-computer-use");
    expect(decidePermission(c, req({ kind: "edit", locations: [{ path: "notes.md" }] })).allow).toBe(true);
    expect(decidePermission(c, req({ kind: "edit", locations: [{ path: "/tasks/t1/out/a.txt" }] })).allow).toBe(true);
    expect(decidePermission(c, req({ kind: "edit", locations: [{ path: "/etc/passwd" }] })).allow).toBe(false);
    expect(decidePermission(c, req({ kind: "edit", locations: [{ path: "../escape" }] })).allow).toBe(false);
    expect(decidePermission(c, req({ kind: "delete" })).allow).toBe(false);
  });

  it("honours allow-all and deny-all", () => {
    expect(decidePermission(ctx("allow-all"), req({ kind: "execute" })).allow).toBe(true);
    expect(selected(decidePermission(ctx("allow-all"), req({ kind: "execute" })))).toBe("ao");
    expect(decidePermission(ctx("deny-all"), req({ title: "penny: ask_human" })).allow).toBe(false);
  });

  it("cancels when no suitable option is offered", () => {
    const only = [{ optionId: "aa", name: "Always", kind: "allow_always" as const }];
    const d = decidePermission(ctx("deny-all"), req({ kind: "read" }, only));
    expect(d.response.outcome.outcome).toBe("cancelled");
    expect(selected(decidePermission(ctx("allow-all"), req({}, only)))).toBe("aa");
  });
});
