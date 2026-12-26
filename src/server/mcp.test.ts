import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectClient, jsonOf, startTestServer, textOf, type TestServer } from "../../tests/server/harness.js";

let ts: TestServer;
beforeAll(async () => {
  ts = await startTestServer();
});
afterAll(() => ts.close());

async function withClient<T>(token: string, fn: (c: Awaited<ReturnType<typeof connectClient>>["client"]) => Promise<T>): Promise<T> {
  const { client, close } = await connectClient(ts.url, token);
  try {
    return await fn(client);
  } finally {
    await close();
  }
}

describe("MCP tools over Streamable HTTP", () => {
  it("lists task tools with descriptions for a tasks-scoped token, without vault tools", async () => {
    const token = ts.token("lister", ["tasks"]);
    await withClient(token, async (c) => {
      const { tools } = await c.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(["answer_question", "cancel_task", "get_artifacts", "get_task", "list_tasks", "send_message", "start_task", "wait_task"]);
      expect(tools.every((t) => (t.description ?? "").length > 20)).toBe(true);
      expect(c.getInstructions()).toContain("wait_task");
    });
  });

  it("start_task passes the spec and the authenticated client name to the engine", async () => {
    await withClient(ts.token("hark", ["tasks"]), async (c) => {
      const res = await c.callTool({ name: "start_task", arguments: { prompt: "open example.com", startUrl: "https://example.com", profile: "work", maxSteps: 10, budgetUsd: 0.5, scheduleHint: "off_peak" } });
      const task = jsonOf(res);
      expect(task.status).toBe("running");
      const stored = ts.engine.tasks.get(task.id);
      expect(stored?.clientId).toBe("hark");
      expect(stored?.spec).toMatchObject({ prompt: "open example.com", startUrl: "https://example.com", profile: "work", maxSteps: 10, budgetUsd: 0.5, scheduleHint: "off_peak" });
    });
  });

  it("start_task with wait returns when the task finishes", async () => {
    await withClient(ts.token("waiter", ["tasks"]), async (c) => {
      const pending = c.callTool({ name: "start_task", arguments: { prompt: "quick", wait: 5 } });
      await new Promise((r) => setTimeout(r, 100));
      const id = [...ts.engine.tasks.values()].find((t) => t.spec.prompt === "quick")?.id ?? "";
      ts.engine.finish(id, { outcome: "success", summary: "done", artifactIds: [] });
      const task = jsonOf(await pending);
      expect(task).toMatchObject({ id, status: "succeeded", result: { summary: "done" } });
    });
  });

  it("wait_task surfaces a pending question first and answer_question resolves it", async () => {
    await withClient(ts.token("asker", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "login" } }));
      const waiting = c.callTool({ name: "wait_task", arguments: { task_id: started.id, timeout_sec: 5 } });
      await new Promise((r) => setTimeout(r, 100));
      const question = ts.engine.ask(started.id, { kind: "code", prompt: "Enter the SMS code", expiresAt: "2030-01-01T00:00:00.000Z" });
      const asked = jsonOf(await waiting);
      expect(asked.status).toBe("waiting_input");
      expect(asked.needs_answer).toMatchObject({ question_id: "q1", kind: "code", prompt: "Enter the SMS code" });
      expect(Object.keys(asked)[0]).toBe("needs_answer");
      expect(asked.next).toContain("answer_question");

      expect(asked.id).toBe(started.id);
      expect(asked.needs_answer?.expires_at).toBe(question.expiresAt);
      for (const alias of ["task_id", "question", "pendingQuestion"]) expect(asked).not.toHaveProperty(alias);

      const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
      const example = [...readme.matchAll(/```json\s+([\s\S]*?)```/g)].find(([block]) => block.includes('"waiting_input"'));
      expect(example).toBeDefined();
      expect(JSON.parse(example![1]!)).toEqual({ needs_answer: asked.needs_answer, id: "task_example", status: asked.status });

      const answered = jsonOf(await c.callTool({ name: "answer_question", arguments: { task_id: asked.id, question_id: asked.needs_answer!.question_id, value: "123456" } }));
      expect(answered.status).toBe("running");
      expect(answered.needs_answer).toBeUndefined();
      expect(ts.engine.lastAnswer).toEqual({ value: "123456", by: "asker" });
      ts.engine.finish(answered.id, { outcome: "success", summary: "Logged in", artifactIds: [] });
      const done = jsonOf(await c.callTool({ name: "wait_task", arguments: { task_id: asked.id } }));
      expect(done).toMatchObject({ id: started.id, status: "succeeded", result: { summary: "Logged in" } });
      expect(done.needs_answer).toBeUndefined();
    });
  });

  it("wait_task returns the current state on timeout instead of failing", async () => {
    await withClient(ts.token("timeouter", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "slow" } }));
      const t0 = Date.now();
      const res = await c.callTool({ name: "wait_task", arguments: { task_id: started.id, timeout_sec: 1 } });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
      expect(res.isError).toBeFalsy();
      expect(jsonOf(res).status).toBe("running");
    });
  });

  it("get_task returns result, usage and optionally recent events", async () => {
    await withClient(ts.token("getter", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "events please" } }));
      for (let i = 1; i <= 5; i++) ts.engine.addEvent(started.id, { type: "message", role: "agent", text: "x".repeat(i * 300) });
      const plain = jsonOf(await c.callTool({ name: "get_task", arguments: { task_id: started.id } }));
      expect(plain.events).toBeUndefined();
      expect(plain.prompt).toBe("events please");
      const withEvents = jsonOf(await c.callTool({ name: "get_task", arguments: { task_id: started.id, include_events: true, event_limit: 2 } }));
      expect(withEvents.events?.map((e) => e.seq)).toEqual([4, 5]);
      expect(withEvents.events?.[1]?.text?.length).toBeLessThan(600);
      const after = jsonOf(await c.callTool({ name: "get_task", arguments: { task_id: started.id, include_events: true, after_seq: 3 } }));
      expect(after.events?.map((e) => e.seq)).toEqual([4, 5]);
    });
  });

  it("send_message and cancel_task reach the engine; messaging a finished task is a conflict", async () => {
    await withClient(ts.token("steer", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "steer me" } }));
      expect(jsonOf<{ ok: boolean }>(await c.callTool({ name: "send_message", arguments: { task_id: started.id, text: "use the blue button" } })).ok).toBe(true);
      expect(ts.engine.messages.at(-1)).toMatchObject({ id: started.id, text: "use the blue button", clientId: "steer" });
      expect(jsonOf(await c.callTool({ name: "cancel_task", arguments: { task_id: started.id } })).status).toBe("cancelled");
      const res = await c.callTool({ name: "send_message", arguments: { task_id: started.id, text: "too late" } });
      expect(res.isError).toBe(true);
      expect(jsonOf<{ error: { code: string } }>(res).error.code).toBe("conflict");
    });
  });

  it("list_tasks filters by status and only shows the caller's tasks", async () => {
    ts.engine.seed({ id: "task_other", clientId: "someone-else", status: "running" });
    await withClient(ts.token("lister2", ["tasks"]), async (c) => {
      const a = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "mine one" } }));
      jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "mine two" } }));
      ts.engine.finish(a.id, { outcome: "success", summary: "ok", artifactIds: [] });
      const all = jsonOf<{ count: number; tasks: Array<{ id: string; status: string }> }>(await c.callTool({ name: "list_tasks", arguments: {} }));
      expect(all.tasks.map((t) => t.id)).not.toContain("task_other");
      expect(all.count).toBe(2);
      const done = jsonOf<{ tasks: Array<{ id: string }> }>(await c.callTool({ name: "list_tasks", arguments: { status: ["succeeded"] } }));
      expect(done.tasks.map((t) => t.id)).toEqual([a.id]);
    });
  });

  it("hides other clients' tasks as not found, but admin tokens see everything", async () => {
    const foreign = ts.engine.seed({ clientId: "someone-else" });
    await withClient(ts.token("nosy", ["tasks"]), async (c) => {
      const res = await c.callTool({ name: "get_task", arguments: { task_id: foreign.id } });
      expect(res.isError).toBe(true);
      expect(jsonOf<{ error: { code: string } }>(res).error.code).toBe("not_found");
    });
    await withClient(ts.token("boss", ["admin"]), async (c) => {
      expect(jsonOf(await c.callTool({ name: "get_task", arguments: { task_id: foreign.id } })).id).toBe(foreign.id);
    });
  });

  it("hides tasks started from the CLI or a schedule from remote clients", async () => {
    const local = ts.engine.seed({});
    await withClient(ts.token("remote", ["tasks"]), async (c) => {
      for (const name of ["get_task", "cancel_task", "get_artifacts"]) {
        const res = await c.callTool({ name, arguments: { task_id: local.id } });
        expect(jsonOf<{ error: { code: string } }>(res).error.code).toBe("not_found");
      }
    });
  });

  it("refuses to continue another client's task session", async () => {
    const foreign = ts.engine.seed({ clientId: "someone-else" });
    await withClient(ts.token("resumer", ["tasks"]), async (c) => {
      const res = await c.callTool({ name: "start_task", arguments: { prompt: "continue", resumeFrom: foreign.id } });
      expect(jsonOf<{ error: { code: string } }>(res).error.code).toBe("not_found");
    });
  });

  it("maps unknown tasks to a structured not_found tool error", async () => {
    await withClient(ts.token("missing", ["tasks"]), async (c) => {
      const res = await c.callTool({ name: "get_task", arguments: { task_id: "task_nope" } });
      expect(res.isError).toBe(true);
      expect(jsonOf<{ error: { code: string; message: string } }>(res).error).toEqual({ code: "not_found", message: "task task_nope not found" });
    });
  });

  it("rejects invalid arguments at the protocol level and hides internal errors", async () => {
    await withClient(ts.token("invalid", ["tasks"]), async (c) => {
      const before = ts.engine.tasks.size;
      for (const args of [{ prompt: "" }, { prompt: "x", wait: 99999 }]) {
        const res = await c.callTool({ name: "start_task", arguments: args });
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("Input validation error");
      }
      expect(ts.engine.tasks.size).toBe(before);
      const original = ts.engine.startTask.bind(ts.engine);
      ts.engine.startTask = async () => {
        throw new Error("secret stack detail /home/user/x");
      };
      const res = await c.callTool({ name: "start_task", arguments: { prompt: "boom" } });
      ts.engine.startTask = original;
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("internal");
      expect(textOf(res)).not.toContain("secret stack detail");
    });
  });

  it("get_artifacts lists, inlines small text/JSON and images, and references the rest", async () => {
    await withClient(ts.token("art", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "artifacts" } }));
      const data = ts.engine.addArtifact(started.id, { name: "result.json", kind: "data", mime: "application/json", data: '{"price":42}' });
      const shot = ts.engine.addArtifact(started.id, { name: "shot.png", kind: "screenshot", mime: "image/png", data: Buffer.from("PNGDATA") });
      const big = ts.engine.addArtifact(started.id, { name: "dump.txt", mime: "text/plain", data: "z".repeat(40_000) });
      const pdf = ts.engine.addArtifact(started.id, { name: "invoice.pdf", kind: "download", mime: "application/pdf", data: Buffer.from("%PDF") });

      const meta = jsonOf<{ count: number; artifacts: Array<{ id: string; text?: string; resource_uri: string }> }>(await c.callTool({ name: "get_artifacts", arguments: { task_id: started.id } }));
      expect(meta.count).toBe(4);
      expect(meta.artifacts.every((a) => a.text === undefined)).toBe(true);

      const res = await c.callTool({ name: "get_artifacts", arguments: { task_id: started.id, include_data: true } });
      const body = jsonOf<{ artifacts: Array<{ id: string; text?: string; image_index?: number; resource_uri: string }> }>(res);
      const byId = new Map(body.artifacts.map((a) => [a.id, a]));
      expect(byId.get(data.id)?.text).toBe('{"price":42}');
      expect(byId.get(shot.id)?.image_index).toBe(0);
      expect(byId.get(big.id)?.text).toBeUndefined();
      expect(byId.get(pdf.id)?.text).toBeUndefined();
      expect(byId.get(pdf.id)?.resource_uri).toBe(`penny://tasks/${started.id}/artifacts/${pdf.id}`);
      const content = res.content as Array<{ type: string; data?: string; mimeType?: string }>;
      const image = content.find((x) => x.type === "image");
      expect(image).toMatchObject({ mimeType: "image/png", data: Buffer.from("PNGDATA").toString("base64") });
    });
  });

  it("exposes tasks and artifacts as MCP resources", async () => {
    await withClient(ts.token("res", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: "resources" } }));
      const art = ts.engine.addArtifact(started.id, { name: "invoice.pdf", kind: "download", mime: "application/pdf", data: Buffer.from("%PDF-1") });
      const txt = ts.engine.addArtifact(started.id, { name: "notes.txt", mime: "text/plain", data: "hello" });

      const listed = await c.listResources();
      expect(listed.resources.map((r) => r.uri)).toContain(`penny://tasks/${started.id}`);
      const templates = await c.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual(["penny://tasks/{id}", "penny://tasks/{id}/artifacts/{artifactId}"]);

      const task = await c.readResource({ uri: `penny://tasks/${started.id}` });
      expect(JSON.parse((task.contents[0] as { text: string }).text)).toMatchObject({ id: started.id, status: "running" });
      const blob = await c.readResource({ uri: `penny://tasks/${started.id}/artifacts/${art.id}` });
      expect(blob.contents[0]).toMatchObject({ mimeType: "application/pdf", blob: Buffer.from("%PDF-1").toString("base64") });
      const text = await c.readResource({ uri: `penny://tasks/${started.id}/artifacts/${txt.id}` });
      expect(text.contents[0]).toMatchObject({ text: "hello" });
    });
  });
});

describe("vault tools and scope gating", () => {
  it("hides vault tools from tokens without vault scopes and rejects direct calls", async () => {
    await withClient(ts.token("tasks-only", ["tasks"]), async (c) => {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names.some((n) => n.startsWith("vault_"))).toBe(false);
      const res = await c.callTool({ name: "vault_add", arguments: { kind: "note", label: "x", fields: { text: "y" } } }).catch((e: unknown) => e);
      expect(res instanceof Error || (res as { isError?: boolean }).isError).toBeTruthy();
    });
    expect(ts.vault.entries.size).toBe(0);
  });

  it("vault:read can list and show previews but not add, update or remove", async () => {
    await ts.vault.add({ kind: "login", label: "GitHub", site: "github.com", fields: { username: "a", password: "super-secret-pw" } });
    await withClient(ts.token("reader", ["vault:read"]), async (c) => {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(["vault_list", "vault_show"]);
      const res = await c.callTool({ name: "vault_list", arguments: { site: "github.com" } });
      const body = jsonOf<{ count: number; entries: Array<{ label: string }> }>(res);
      expect(body.entries[0]?.label).toBe("GitHub");
      expect(textOf(res)).not.toContain("super-secret-pw");
    });
  });

  it("never lists a card record an older version saved, and refuses to add one", async () => {
    ts.vault.entries.set("sec_oldcard", { id: "sec_oldcard", kind: "card", label: "Old Visa", fields: ["number"], hints: { number: "•••• 4242" }, tags: [], createdAt: "x", updatedAt: "x" });
    await withClient(ts.token("writer2", ["vault:read", "vault:write"]), async (c) => {
      const listed = await c.callTool({ name: "vault_list", arguments: {} });
      expect(textOf(listed)).not.toContain("Old Visa");
      expect(jsonOf<{ entries: Array<{ kind: string }> }>(listed).entries.some((e) => e.kind === "card")).toBe(false);
      const add = await c.callTool({ name: "vault_add", arguments: { kind: "card", label: "Visa", fields: { number: "4242424242424242" } } }).catch((e: unknown) => e);
      expect(add instanceof Error || (add as { isError?: boolean }).isError).toBeTruthy();
      const list = (await c.listTools()).tools.find((x) => x.name === "vault_list");
      expect(JSON.stringify(list?.inputSchema)).not.toContain("card");
    });
    ts.vault.entries.delete("sec_oldcard");
  });

  it("vault:write can add (preview only), update and remove", async () => {
    await withClient(ts.token("writer", ["vault:read", "vault:write"]), async (c) => {
      const names = (await c.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual(["vault_add", "vault_list", "vault_remove", "vault_show", "vault_update"]);
      const tool = (await c.listTools()).tools.find((t) => t.name === "vault_add");
      expect(tool?.description).toContain("penny-cua vault add");
      const res = await c.callTool({ name: "vault_add", arguments: { kind: "api_key", label: "Stripe", fields: { key: "sk_live_VERYSECRET" } } });
      const added = jsonOf<{ added: { id: string; fields: string[] } }>(res).added;
      expect(added.fields).toEqual(["key"]);
      expect(textOf(res)).not.toContain("sk_live_VERYSECRET");
      const updated = jsonOf<{ updated: { label: string; fields: string[] } }>(await c.callTool({ name: "vault_update", arguments: { id: added.id, label: "Stripe live", fields: { service: "stripe" } } })).updated;
      expect(updated).toMatchObject({ label: "Stripe live", fields: ["key", "service"] });
      expect(jsonOf(await c.callTool({ name: "vault_remove", arguments: { id: added.id } }))).toEqual({ removed: true, id: added.id, kind: "api_key", label: "Stripe live" });
      expect(jsonOf(await c.callTool({ name: "vault_remove", arguments: { id: added.id } }))).toEqual({ removed: false, id: added.id, reason: "not_found" });
    });
  });

  it("gives vault:write alone the write tools, and audits vault actions by id and field name, never values", async () => {
    const own = await startTestServer();
    try {
      const { client: writeOnly, close: closeWriteOnly } = await connectClient(own.url, own.token("write-only", ["vault:write"]));
      expect((await writeOnly.listTools()).tools.map((t) => t.name).sort()).toEqual(["vault_add", "vault_remove", "vault_update"]);
      await closeWriteOnly();

      const { client: c, close } = await connectClient(own.url, own.token("vault-audited", ["vault:read", "vault:write"]));
      const added = jsonOf<{ added: { id: string } }>(await c.callTool({ name: "vault_add", arguments: { kind: "login", label: "Audited", site: "example.com", fields: { username: "audit-user-name", password: "audit-password-value" } } })).added;
      await c.callTool({ name: "vault_update", arguments: { id: added.id, fields: { password: "audit-password-rotated" }, overwrite: true } });
      await c.callTool({ name: "vault_remove", arguments: { id: added.id } });
      await close();

      const records = own.audit.tail(100).filter((r) => r.client === "vault-audited");
      expect(records.map((r) => r.action)).toEqual(["vault_add", "vault_update", "vault_remove"]);
      expect(records.every((r) => r.outcome === "ok" && r.detail?.startsWith("vault:sec_"))).toBe(true);
      expect(records[1]?.detail).toContain("set=password");
      const raw = readFileSync(own.paths.auditLog, "utf8") + own.logs.join("\n");
      for (const secret of ["audit-user-name", "audit-password-value", "audit-password-rotated"]) expect(raw).not.toContain(secret);
    } finally {
      await own.close();
    }
  });

  it("reports a locked vault as an error", async () => {
    const locked = await startTestServer();
    try {
      locked.vault.unlocked = false;
      const { client, close } = await connectClient(locked.url, locked.token("v", ["vault:read"]));
      const res = await client.callTool({ name: "vault_list", arguments: {} });
      expect(res.isError).toBe(true);
      expect(jsonOf<{ error: { code: string } }>(res).error.code).toBe("vault_locked");
      await close();
    } finally {
      await locked.close();
    }
  });
});

describe("audit trail", () => {
  it("records tool calls with client, task id and request id but never prompt text or answers", async () => {
    const secretPrompt = "log in with hunter2-super-secret";
    await withClient(ts.token("audited", ["tasks"]), async (c) => {
      const started = jsonOf(await c.callTool({ name: "start_task", arguments: { prompt: secretPrompt } }));
      ts.engine.ask(started.id);
      await c.callTool({ name: "answer_question", arguments: { task_id: started.id, question_id: "q1", value: "987654" } });
    });
    const records = ts.audit.tail(50).filter((r) => r.client === "audited");
    expect(records.map((r) => r.action)).toEqual(expect.arrayContaining(["start_task", "answer_question"]));
    const start = records.find((r) => r.action === "start_task");
    expect(start).toMatchObject({ outcome: "ok", ip: expect.any(String), requestId: expect.stringMatching(/^req_/), detail: expect.stringMatching(/^sha256:/) });
    expect(start?.taskId).toMatch(/^task_/);
    const raw = JSON.stringify(ts.audit.tail(1000));
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("987654");
  });
});
