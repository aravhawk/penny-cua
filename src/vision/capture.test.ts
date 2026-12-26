import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { captureAnnotated } from "./capture.js";

it("keeps simultaneous file-backed screenshots separate and removes both files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vision-"));
  const paths: string[] = [];
  try {
    // agent-browser's default file name uses the current millisecond. Both captures happen in one tick.
    const capture = (label: string) => captureAnnotated(async (tool, args) => {
      if (tool !== "agent_browser_screenshot") return { content: [] };
      const path = String(args["path"] ?? join(dir, "screenshot-123.png"));
      paths.push(path);
      writeFileSync(path, label);
      return { content: [{ type: "text", text: path }] };
    }, { detail: "high", lowPx: 512 });
    const shots = await Promise.all([capture("first"), capture("second")]);
    expect(shots.map((shot) => Buffer.from(shot.data, "base64").toString())).toEqual(["first", "second"]);
    expect(new Set(paths).size).toBe(2);
    expect(paths.some((p) => existsSync(p))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects an empty screenshot instead of sending an empty image to the model", async () => {
  await expect(captureAnnotated(async () => ({ content: [{ type: "image", mimeType: "image/png", data: "" }] }), { detail: "low", lowPx: 512 })).rejects.toThrow(/no screenshot/);
});
