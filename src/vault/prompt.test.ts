import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { HiddenLineParser, PromptAbortedError, confirm, promptHidden, promptLine, type PromptIO } from "./prompt.js";

describe("HiddenLineParser", () => {
  it("collects characters until Enter", () => {
    const p = new HiddenLineParser();
    expect(p.push("hel")).toBeUndefined();
    expect(p.push("lo\r")).toBe("hello");
  });
  it("handles backspace, pasted text, unicode and escape sequences", () => {
    const p = new HiddenLineParser();
    expect(p.push("abcd\u007f\u007fX\u001b[A\u001b[3~é\n")).toBe("abXé");
  });
  it("aborts on Ctrl-C and on Ctrl-D with empty input; Ctrl-D submits otherwise", () => {
    expect(() => new HiddenLineParser().push("ab\u0003")).toThrow(PromptAbortedError);
    expect(() => new HiddenLineParser().push("\u0004")).toThrow(PromptAbortedError);
    expect(new HiddenLineParser().push("ab\u0004")).toBe("ab");
  });
});

function pipedIO(input: string): { io: PromptIO; out: () => string } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let written = "";
  stdout.on("data", (d: Buffer) => (written += d.toString()));
  stdin.end(input);
  return { io: { input: stdin, output: stdout }, out: () => written };
}

describe("prompts", () => {
  it("reads consecutive lines from piped input and writes only the question", async () => {
    const { io, out } = pipedIO("first-secret\nsecond-secret\r\nthird");
    expect(await promptHidden("Pass: ", io)).toBe("first-secret");
    expect(await promptHidden("Again: ", io)).toBe("second-secret");
    expect(await promptLine("Name: ", io)).toBe("third");
    expect(out()).not.toContain("secret");
    expect(out()).toContain("Pass: ");
  });
  it("aborts when input ends", async () => {
    const { io } = pipedIO("");
    await expect(promptHidden("Pass: ", io)).rejects.toThrow(PromptAbortedError);
  });
  it("confirm accepts y/yes only", async () => {
    expect(await confirm("ok?", pipedIO("YES\n").io)).toBe(true);
    expect(await confirm("ok?", pipedIO("n\n").io)).toBe(false);
    expect(await confirm("ok?", pipedIO("\n").io)).toBe(false);
  });
  it("uses raw mode on a TTY, does not echo, and restores the terminal", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    const stdout = new PassThrough();
    let written = "";
    stdout.on("data", (d: Buffer) => (written += d.toString()));
    const pending = promptHidden("Secret: ", { input: stdin, output: stdout });
    stdin.write("hunter2");
    stdin.write("x\u007f\r");
    expect(await pending).toBe("hunter2");
    expect(stdin.setRawMode.mock.calls.map((c) => c[0])).toEqual([true, false]);
    expect(written).not.toContain("hunter2");
    expect(written).toBe("Secret: \n");
  });
  it("restores the terminal and rejects on Ctrl-C", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    const pending = promptHidden("Secret: ", { input: stdin, output: new PassThrough() });
    stdin.write("abc\u0003");
    await expect(pending).rejects.toThrow(PromptAbortedError);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
  });
});
