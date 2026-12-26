import { ChildProcess, spawn } from "node:child_process";
import type * as ChildProcessModule from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AgentBrowserDriver } from "./driver.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

it("preserves snapshot text when a UTF-8 character spans stdout chunks", async () => {
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const browser = new AgentBrowserDriver({ binary: { command: "agent-browser", args: [], source: "path" }, configFile: "c", env: {} });
  const pending = browser.snapshot();
  const text = '- button "Next →" [ref=e1]';
  const bytes = Buffer.from(JSON.stringify({ content: [{ type: "text", text }] }));
  const split = bytes.indexOf("→") + 1;
  child.stdout.write(bytes.subarray(0, split));
  child.stdout.end(bytes.subarray(split));
  child.emit("close", 0);
  await expect(pending).resolves.toBe(text);
});

function driver(): { driver: AgentBrowserDriver; calls: Array<{ tool: string; args: Record<string, unknown> }> } {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const exec = async (tool: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string; data?: string }> }> => {
    calls.push({ tool, args });
    return { content: tool === "agent_browser_screenshot" ? [{ type: "image", data: Buffer.from("png").toString("base64") }] : [{ type: "text", text: "ok" }] };
  };
  return { driver: new AgentBrowserDriver({ binary: { command: "x", args: [], source: "path" }, configFile: "c", env: {}, exec }), calls };
}

describe("AgentBrowserDriver secrets and screenshots", () => {
  it("reads a screenshot too large for inline delivery and cleans up its private path", async () => {
    let path = "";
    const browser = new AgentBrowserDriver({
      binary: { command: "agent-browser", args: [], source: "path" },
      configFile: "c",
      env: {},
      exec: async (tool, args) => {
        if (tool !== "agent_browser_screenshot") return { content: [] };
        path = String(args["path"] ?? "");
        if (path) writeFileSync(path, "large png");
        return { content: [{ type: "text", text: path }] };
      },
    });
    await expect(browser.screenshot()).resolves.toEqual(Buffer.from("large png"));
    expect(path).toMatch(/\.png$/);
    expect(existsSync(path)).toBe(false);
  });

  it("tags the field it filled as secret, so the next screenshot blurs it", async () => {
    const d = driver();
    await d.driver.fill("@e4", "hunter2");
    expect(d.calls.map((c) => c.tool)).toEqual(["agent_browser_fill", "agent_browser_eval"]);
    expect(String(d.calls[1]?.args["script"])).toContain("data-penny-secret");
  });

  it("blurs password and secret fields only while the screenshot is taken, and can annotate it", async () => {
    const d = driver();
    const png = await d.driver.screenshot({ annotate: true });
    expect(png.toString()).toBe("png");
    expect(d.calls.map((c) => c.tool)).toEqual(["agent_browser_eval", "agent_browser_screenshot", "agent_browser_eval"]);
    expect(String(d.calls[0]?.args["script"])).toContain("input[type=password], [data-penny-secret]");
    expect(String(d.calls[0]?.args["script"])).toContain("blur(8px)");
    expect(String(d.calls[2]?.args["script"])).toContain("remove()");
    expect(d.calls[1]?.args).toEqual({ annotate: true, path: expect.stringMatching(/penny-shot-[^/]+\/capture\.png$/) });
    expect(existsSync(String(d.calls[1]?.args["path"]))).toBe(false);
  });

  it("removes the blur even when the screenshot fails", async () => {
    const calls: string[] = [];
    const failing = new AgentBrowserDriver({
      binary: { command: "x", args: [], source: "path" },
      configFile: "c",
      env: {},
      exec: async (tool) => {
        calls.push(tool);
        return tool === "agent_browser_screenshot" ? { isError: true, content: [{ type: "text", text: "boom" }] } : { content: [{ type: "text", text: "ok" }] };
      },
    });
    await expect(failing.screenshot()).rejects.toThrow("boom");
    expect(calls).toEqual(["agent_browser_eval", "agent_browser_screenshot", "agent_browser_eval"]);
  });
});

describe("AgentBrowserDriver.close", () => {
  const withResult = (result: object) =>
    new AgentBrowserDriver({ binary: { command: "x", args: [], source: "path" }, configFile: "c", env: {}, exec: async () => result as never });

  it("resolves when agent-browser reports the browser closed, or none running", async () => {
    await expect(withResult({ content: [{ type: "text", text: "{}" }], structuredContent: { response: { success: true, data: { closed: true } } } }).close()).resolves.toBeUndefined();
  });

  it("rejects when agent-browser reports an error, so the profile is not treated as free", async () => {
    await expect(withResult({ isError: true, content: [{ type: "text", text: "close failed" }] }).close()).rejects.toThrow(/close failed/);
    await expect(withResult({ content: [{ type: "text", text: "daemon busy" }], structuredContent: { response: { success: false, error: "daemon busy" } } }).close()).rejects.toThrow(/daemon busy/);
  });

  it("rejects when agent-browser does not answer in time", async () => {
    const hung = new AgentBrowserDriver({ binary: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)", "--"], source: "path" }, configFile: "c", env: {}, timeoutMs: 300 });
    await expect(hung.close()).rejects.toThrow(/timed out/);
  });
});
