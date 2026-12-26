import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { UpstreamCall } from "../browser/batch.js";
import { PennyError } from "../util/errors.js";
import { BLUR_OFF, BLUR_ON } from "./blur.js";
import { downscalePng } from "./png.js";

export interface Shot {
  /** Base64 PNG. */
  data: string;
  mimeType: "image/png";
  /** What the numbers on the picture mean, in words the model can match against the snapshot. */
  legend: string;
}

export type Detail = "low" | "high";

const MAX_LEGEND = 30;
const ROW = /^\s*- (\w[\w-]*)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

interface Annotation {
  ref: string;
  role?: string;
  box?: { x: number; y: number; width: number; height: number };
}

function annotationsOf(result: CallToolResult): Annotation[] {
  const data = (result.structuredContent as { response?: { data?: { annotations?: unknown } } } | undefined)?.response?.data;
  return Array.isArray(data?.annotations) ? (data.annotations as Annotation[]) : [];
}

/** agent-browser's timestamp filenames can collide across sessions. Large images are only returned on disk. */
export async function capturePng<T extends { isError?: boolean; content?: Array<{ type: string; data?: unknown }> }>(
  take: (path: string) => Promise<T>,
): Promise<{ png: Buffer; result: T }> {
  const dir = mkdtempSync(join(tmpdir(), "penny-shot-"));
  const path = join(dir, "capture.png");
  try {
    const result = await take(path);
    const data = result.content?.find((part) => part.type === "image")?.data;
    const png = typeof data === "string" && data ? Buffer.from(data, "base64") : existsSync(path) ? readFileSync(path) : undefined;
    if (result.isError || !png?.length) throw new PennyError("agent-browser returned no screenshot data", "browser_error", 502);
    return { png, result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function describeRef(snapshot: string, ref: string): string {
  const line = snapshot.split("\n").find((l) => new RegExp("ref=" + ref + "\\b").test(l));
  const match = line ? ROW.exec(line) : null;
  if (!match) return "";
  const hint = /hint="([^"]*)"/.exec(match[3] ?? "")?.[1];
  return [match[1], match[2] ? '"' + match[2] + '"' : "", hint ?? ""].filter(Boolean).join(" ");
}

/**
 * An annotated screenshot of the current page for the agent's own model: numbered labels on the
 * interactive elements (label N is ref @eN), password and vault-filled fields blurred while it is taken,
 * and, for a low-detail look, shrunk so its longest side is lowPx.
 */
export async function captureAnnotated(call: UpstreamCall, opts: { detail: Detail; lowPx: number; snapshot?: string }): Promise<Shot> {
  await call("agent_browser_eval", { script: BLUR_ON }).catch(() => undefined);
  const { png, result } = await capturePng((path) => call("agent_browser_screenshot", { annotate: true, path }))
    .finally(() => call("agent_browser_eval", { script: BLUR_OFF }).catch(() => undefined));
  const scaled = opts.detail === "low" ? downscalePng(png, opts.lowPx) : undefined;
  const scale = scaled?.scale ?? 1;
  const entries = annotationsOf(result)
    .slice(0, MAX_LEGEND)
    .map((a) => {
      const box = a.box ? ` (${[a.box.x, a.box.y, a.box.width, a.box.height].map((n) => Math.round(n * scale)).join(",")})` : "";
      return `@${a.ref.replace(/^@/, "")} ${describeRef(opts.snapshot ?? "", a.ref.replace(/^@/, "")) || a.role || "element"}${box}`;
    });
  const size = scaled ? `${scaled.width}x${scaled.height}` : "full size";
  const legend = `Annotated screenshot (${size}${opts.detail === "low" ? ", low detail" : ""}). Label N marks element @eN; boxes are x,y,width,height in image pixels.${entries.length ? "\n" + entries.join("\n") : ""}`;
  return { data: (scaled?.png ?? png).toString("base64"), mimeType: "image/png", legend };
}
