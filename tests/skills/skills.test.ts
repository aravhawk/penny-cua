import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Command } from "commander";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProgram } from "../../src/cli/program.js";
import { configSchema } from "../../src/config/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { createLogger } from "../../src/util/logger.js";
import { FakeEngine, FakeVault } from "../server/harness.js";

/**
 * The public Agent Skills in skills/<name>/SKILL.md are installed by "npx skills add aravhawk/penny-cua".
 * This keeps them installable and honest: valid frontmatter, and every MCP tool call, CLI command, flag
 * and config key they mention exists in the code.
 */

const root = fileURLToPath(new URL("../../", import.meta.url));
const skillsDir = join(root, "skills");
const FENCE = "\u0060\u0060\u0060";
const TICK = "\u0060";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const skillNames = readdirSync(skillsDir).sort();
const docs = walk(skillsDir)
  .filter((f) => f.endsWith(".md"))
  .map((file) => ({ file: relative(root, file), text: readFileSync(file, "utf8") }));

function frontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (!kv?.[1]) throw new Error("unsupported frontmatter line: " + line);
    fields[kv[1]] = kv[2] ?? "";
  }
  return fields;
}

/** Text inside inline code spans and fenced code blocks, one entry per span or block line. */
function codeSnippets(text: string): string[] {
  const out: string[] = [];
  const parts = text.split(FENCE);
  parts.forEach((part, i) => {
    if (i % 2 === 1) out.push(...part.replace(/\\\n\s*/g, " ").split("\n").slice(1));
    else for (const m of part.matchAll(new RegExp(TICK + "([^" + TICK + "\n]+)" + TICK, "g"))) if (m[1]) out.push(m[1]);
  });
  return out;
}

function shellWords(line: string): string[] {
  const words: string[] = [];
  for (const m of line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const word = m[3];
    if (word !== undefined && (/^(\||&&|\|\||;|&|>|2>|#)/.test(word))) break;
    words.push(m[1] ?? m[2] ?? word ?? "");
  }
  return words;
}

/** Each "penny-cua ..." command line: at the start of a snippet or after a shell separator. */
function cliInvocations(snippet: string): string[][] {
  const out: string[][] = [];
  for (const m of snippet.matchAll(/(?:^|&&\s*|;\s*|\$\s+)penny-cua((?:\s+\S+)*)/g)) out.push(shellWords(m[1] ?? ""));
  return out;
}

function checkCli(program: Command, words: string[]): string | undefined {
  let cmd = program;
  const lineage = (c: Command): Command[] => (c.parent ? [c, ...lineage(c.parent)] : [c]);
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word.startsWith("-")) {
      const flag = word.split("=")[0] ?? word;
      if (["-h", "--help", "-V", "--version"].includes(flag)) continue;
      const option = lineage(cmd).flatMap((c) => c.options).find((o) => o.long === flag || o.short === flag);
      if (!option) return "unknown option " + flag + " for \"" + cmd.name() + "\"";
      if (option.variadic) while (i + 1 < words.length && !(words[i + 1] ?? "").startsWith("-")) i++;
      else if ((option.required || option.optional) && !word.includes("=")) i++;
      continue;
    }
    if (cmd.commands.length === 0) continue;
    const sub = cmd.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!sub) return "unknown command \"" + word + "\" under \"" + cmd.name() + "\"";
    cmd = sub;
  }
  return undefined;
}

/** The JSON argument of each "tool_name({...})" call written in the docs. */
function toolCalls(text: string): Array<{ name: string; args?: string }> {
  const calls: Array<{ name: string; args?: string }> = [];
  for (const m of text.matchAll(/\b([a-z]+(?:_[a-z]+)+)\(/g)) {
    const name = m[1] ?? "";
    const start = (m.index ?? 0) + m[0].length;
    let depth = 0;
    let inString = false;
    let end = start;
    for (; end < text.length; end++) {
      const ch = text[end];
      if (inString) {
        if (ch === "\\") end++;
        else if (ch === "\"") inString = false;
      } else if (ch === "\"") inString = true;
      else if (ch === "{" || ch === "[" || ch === "(") depth++;
      else if (ch === "}" || ch === "]") depth--;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    const args = text.slice(start, end).trim();
    calls.push({ name, ...(args ? { args } : {}) });
  }
  return calls;
}

type Schema = z.ZodType;
function configKeyExists(path: string[]): boolean {
  let cur: Schema | undefined = configSchema;
  for (const seg of path) {
    while (cur instanceof z.ZodDefault || cur instanceof z.ZodOptional) cur = (cur as z.ZodDefault<Schema> | z.ZodOptional<Schema>).unwrap() as Schema;
    if (cur instanceof z.ZodObject) cur = (cur.shape as Record<string, Schema>)[seg];
    else if (cur instanceof z.ZodRecord) cur = cur.valueType as Schema;
    else return false;
    if (!cur) return false;
  }
  return true;
}

let mcpTools: Map<string, Set<string>>;
let close: () => Promise<void>;
beforeAll(async () => {
  const server = createMcpServer({ engine: new FakeEngine(), vault: new FakeVault(), logger: createLogger({ level: "error", sink: () => undefined }), principal: { id: "test", name: "test", scopes: ["admin"] } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "skills-test", version: "0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  mcpTools = new Map(tools.map((t) => [t.name, new Set(Object.keys(t.inputSchema.properties ?? {}))]));
  close = async () => {
    await client.close();
    await server.close();
  };
});
afterAll(() => close());

/** Tools the computer-use agent itself gets; the skills may name them when explaining what happens inside a task. */
const agentTools = new Set(
  [...walk(join(root, "src/identity")), join(root, "src/engine/tools/builtin.ts")]
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/name: "([a-z_]+)"/g)].map((m) => m[1] ?? "")),
);

describe("public agent skills", () => {
  it("are skills/<name>/SKILL.md folders only, so the CLI lists exactly these", () => {
    expect(skillNames.length).toBeGreaterThan(0);
    for (const name of skillNames) {
      expect(statSync(join(skillsDir, name)).isDirectory(), "skills/" + name + " must be a folder").toBe(true);
      expect(existsSync(join(skillsDir, name, "SKILL.md")), "skills/" + name + "/SKILL.md").toBe(true);
    }
    expect(walk(join(root, "prompts")).some((f) => f.endsWith("SKILL.md"))).toBe(false);
  });

  it("have valid frontmatter: a lowercase-hyphenated name matching the folder and a trigger-focused description", () => {
    for (const name of skillNames) {
      const fields = frontmatter(readFileSync(join(skillsDir, name, "SKILL.md"), "utf8"));
      expect(fields, name + ": frontmatter").toBeDefined();
      expect(Object.keys(fields ?? {}).sort()).toEqual(["description", "name"]);
      expect(fields?.["name"]).toBe(name);
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(name.length).toBeLessThanOrEqual(64);
      const description = fields?.["description"] ?? "";
      expect(description.length, name + ": description length").toBeGreaterThan(80);
      expect(description.length, name + ": description length").toBeLessThanOrEqual(1024);
      expect(description).toMatch(/\bwhen\b/i);
      expect(description).not.toMatch(/[<>]/);
    }
  });

  it("link only to files that exist", () => {
    for (const { file, text } of docs) {
      for (const m of text.matchAll(/\]\(([^)#\s]+)\)/g)) {
        const target = m[1] ?? "";
        if (/^[a-z]+:/.test(target)) continue;
        expect(existsSync(join(root, file, "..", target)), file + " links to " + target).toBe(true);
      }
    }
  });

  it("call only MCP tools that exist, with arguments those tools take", () => {
    for (const { file, text } of docs) {
      for (const call of toolCalls(text)) {
        const known = mcpTools.get(call.name);
        expect(known !== undefined || agentTools.has(call.name), file + ": unknown tool " + call.name).toBe(true);
        if (!known || !call.args) continue;
        const args = JSON.parse(call.args) as Record<string, unknown>;
        for (const key of Object.keys(args)) expect(known.has(key), file + ": " + call.name + " has no argument " + key).toBe(true);
      }
    }
  });

  it("cover every task tool the server offers", () => {
    const text = docs.filter((d) => d.file.startsWith("skills/penny-cua/")).map((d) => d.text).join("\n");
    for (const name of mcpTools.keys()) expect(text, "skills/penny-cua never mentions " + name).toContain(TICK + name);
  });

  it("use only penny-cua commands and flags that exist", () => {
    const program = createProgram();
    let checked = 0;
    for (const { file, text } of docs) {
      for (const snippet of codeSnippets(text)) {
        for (const words of cliInvocations(snippet)) {
          checked++;
          expect(checkCli(program, words), file + ": penny-cua " + words.join(" ")).toBeUndefined();
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("name only config keys that exist", () => {
    const top = new Set(Object.keys(configSchema.shape));
    for (const { file, text } of docs) {
      for (const snippet of codeSnippets(text)) {
        if (!/^[a-z][A-Za-z]*(\.[A-Za-z<>]+)+$/.test(snippet)) continue;
        const path = snippet.split(".").map((s) => (s.startsWith("<") ? "*" : s));
        if (!top.has(path[0] ?? "")) continue;
        expect(configKeyExists(path), file + ": unknown config key " + snippet).toBe(true);
      }
    }
  });
});
