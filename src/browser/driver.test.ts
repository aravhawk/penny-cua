import { describe, expect, it } from "vitest";
import { AgentBrowserDriver } from "./driver.js";

function driver(): { driver: AgentBrowserDriver; calls: Array<{ tool: string; args: Record<string, unknown> }> } {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const exec = async (tool: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string; data?: string }> }> => {
    calls.push({ tool, args });
    return { content: tool === "agent_browser_screenshot" ? [{ type: "image", data: Buffer.from("png").toString("base64") }] : [{ type: "text", text: "ok" }] };
  };
  return { driver: new AgentBrowserDriver({ binary: { command: "x", args: [], source: "path" }, configFile: "c", env: {}, exec }), calls };
}

describe("AgentBrowserDriver secrets and screenshots", () => {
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
    expect(d.calls[1]?.args).toEqual({ annotate: true });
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
