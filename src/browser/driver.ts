import { spawn } from "node:child_process";
import type { BrowserDriver } from "../types.js";
import { BLUR_OFF, BLUR_ON } from "../vision/blur.js";
import { PennyError } from "../util/errors.js";
import type { ResolvedBinary } from "./binary.js";

interface McpCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: { exitCode?: number; response?: { success?: boolean; error?: unknown; data?: Record<string, unknown> }; stderr?: string };
}

export interface DriverOptions {
  binary: ResolvedBinary;
  configFile: string;
  env: Record<string, string>;
  timeoutMs?: number;
  /** Test seam: replaces the child process invocation. */
  exec?: (tool: string, args: Record<string, unknown>) => Promise<McpCallResult>;
}


/**
 * Drives the same agent-browser session the ACP agent uses, through `agent-browser mcp call <tool> -`.
 * Arguments (including secret text) travel over the child's stdin as JSON, never argv or the environment.
 */
export class AgentBrowserDriver implements BrowserDriver {
  constructor(private readonly opts: DriverOptions) {}

  private run(tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    if (this.opts.exec) return this.opts.exec(tool, args);
    const { binary, configFile, env, timeoutMs = 60_000 } = this.opts;
    return new Promise((resolve, reject) => {
      const child = spawn(binary.command, [...binary.args, "--config", configFile, "mcp", "call", tool, "-"], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new PennyError(`agent-browser ${tool} timed out after ${timeoutMs}ms`, "browser_timeout", 504));
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new PennyError(`failed to run agent-browser: ${e.message}`, "browser_unavailable", 503));
      });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(out) as McpCallResult);
        } catch {
          reject(new PennyError(`agent-browser ${tool} returned unparseable output${err ? `: ${err.slice(0, 200)}` : ""}`, "browser_error", 502));
        }
      });
      child.stdin.end(JSON.stringify(args));
    });
  }

  private async call(tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const res = await this.run(tool, args);
    if (res.isError || res.structuredContent?.response?.success === false) {
      const text = res.content?.find((c) => c.type === "text")?.text ?? "browser command failed";
      throw new PennyError(text.slice(0, 500), "browser_error", 502);
    }
    return res;
  }

  private async text(tool: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.call(tool, args);
    return res.content?.find((c) => c.type === "text")?.text ?? "";
  }

  /** Tag the field that just took focus as secret, so screenshots blur it. A ref cannot be resolved from page script, but fill focuses its target. */
  private async markSecret(): Promise<void> {
    await this.call("agent_browser_eval", { script: "document.activeElement && document.activeElement.setAttribute('data-penny-secret', '1')" }).catch(() => undefined);
  }

  async fill(selector: string, text: string): Promise<void> {
    await this.call("agent_browser_fill", { selector, text });
    await this.markSecret();
  }

  async type(selector: string, text: string): Promise<void> {
    await this.call("agent_browser_type", { selector, text, clear: true });
    await this.markSecret();
  }

  async press(key: string): Promise<void> {
    await this.call("agent_browser_press", { key });
  }

  async click(selector: string): Promise<void> {
    await this.call("agent_browser_click", { selector });
  }

  snapshot(opts?: { interactiveOnly?: boolean }): Promise<string> {
    return this.text("agent_browser_snapshot", { interactive: opts?.interactiveOnly ?? true });
  }

  async screenshot(opts?: { annotate?: boolean }): Promise<Buffer> {
    await this.call("agent_browser_eval", { script: BLUR_ON }).catch(() => undefined);
    try {
      const res = await this.call("agent_browser_screenshot", opts?.annotate ? { annotate: true } : {});
      const image = res.content?.find((c) => c.type === "image" && c.data);
      if (!image?.data) throw new PennyError("agent-browser returned no screenshot data", "browser_error", 502);
      return Buffer.from(image.data, "base64");
    } finally {
      await this.call("agent_browser_eval", { script: BLUR_OFF }).catch(() => undefined);
    }
  }

  url(): Promise<string> {
    return this.text("agent_browser_get_url", {});
  }

  title(): Promise<string> {
    return this.text("agent_browser_get_title", {});
  }

  async evalJs(script: string): Promise<unknown> {
    const res = await this.call("agent_browser_eval", { script });
    return res.structuredContent?.response?.data?.["result"];
  }

  getText(selector: string): Promise<string> {
    return this.text("agent_browser_get_text", { selector });
  }

  async open(url: string): Promise<void> {
    await this.call("agent_browser_open", { url });
  }

  /**
   * Close this session's browser. Rejects when agent-browser reports an error or does not answer in time, so
   * the caller keeps treating the profile as held (a Chromium that is still running still has it locked).
   * With no browser running, agent-browser reports success.
   */
  async close(): Promise<void> {
    await this.call("agent_browser_close", {});
  }
}
