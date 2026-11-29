import type { Readable, Writable } from "node:stream";

export interface PromptIO {
  input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  /** Prompts go here (stderr by default) so stdout stays clean for piping. */
  output: Writable;
}

export class PromptAbortedError extends Error {
  constructor() {
    super("Input cancelled");
    this.name = "PromptAbortedError";
  }
}

const ESC = String.fromCharCode(27);
const ESCAPE_SEQUENCE = new RegExp(`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|O.|.)`, "gu");

/**
 * Line editor for raw-mode terminals: handles Enter, Backspace, Ctrl-C/Ctrl-D, escape sequences
 * and pasted text. Pure, so it can be tested without a TTY.
 */
export class HiddenLineParser {
  private buffer: string[] = [];

  /** Feeds a chunk. Returns the finished line (or throws on Ctrl-C), else undefined. */
  push(chunk: string): string | undefined {
    for (const ch of chunk.replace(ESCAPE_SEQUENCE, "")) {
      if (ch === "\r" || ch === "\n") return this.buffer.join("");
      if (ch === "\u0003") throw new PromptAbortedError();
      if (ch === "\u0004") {
        if (this.buffer.length === 0) throw new PromptAbortedError();
        return this.buffer.join("");
      }
      if (ch === "\u007f" || ch === "\b") this.buffer.pop();
      else if (ch >= " ") this.buffer.push(ch);
    }
    return undefined;
  }
}

const queues = new WeakMap<object, LineQueue>();

/** Buffers piped (non-TTY) stdin so consecutive prompts each get one line. */
class LineQueue {
  private pending = "";
  private ended = false;
  private waiter: (() => void) | undefined;

  constructor(stream: Readable) {
    stream.setEncoding?.("utf8");
    stream.on("data", (d: string | Buffer) => {
      this.pending += d.toString();
      this.waiter?.();
    });
    const end = () => {
      this.ended = true;
      this.waiter?.();
    };
    stream.on("end", end);
    stream.on("close", end);
  }

  async next(): Promise<string | undefined> {
    for (;;) {
      const nl = this.pending.indexOf("\n");
      if (nl >= 0) {
        const line = this.pending.slice(0, nl).replace(/\r$/, "");
        this.pending = this.pending.slice(nl + 1);
        return line;
      }
      if (this.ended) {
        if (!this.pending) return undefined;
        const rest = this.pending;
        this.pending = "";
        return rest;
      }
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }
}

function defaultIO(): PromptIO {
  return { input: process.stdin, output: process.stderr };
}

async function readLine(io: PromptIO): Promise<string> {
  let queue = queues.get(io.input);
  if (!queue) {
    queue = new LineQueue(io.input);
    queues.set(io.input, queue);
  }
  const line = await queue.next();
  if (line === undefined) throw new PromptAbortedError();
  return line;
}

function readLineTty(io: PromptIO): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const onData = (data: Buffer | string) => {
      text += data.toString();
      const nl = text.indexOf("\n");
      if (nl < 0) return;
      io.input.off("data", onData);
      io.input.pause();
      resolve(text.slice(0, nl).replace(/\r$/, ""));
    };
    io.input.resume();
    io.input.on("data", onData);
  });
}

function readHiddenTty(io: PromptIO): Promise<string> {
  return new Promise((resolve, reject) => {
    const parser = new HiddenLineParser();
    const input = io.input;
    const finish = (fn: () => void) => {
      input.off("data", onData);
      input.setRawMode?.(false);
      input.pause();
      io.output.write("\n");
      fn();
    };
    const onData = (data: Buffer | string) => {
      try {
        const line = parser.push(data.toString());
        if (line !== undefined) finish(() => resolve(line));
      } catch (err) {
        finish(() => reject(err));
      }
    };
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
  });
}

/** Reads a secret without echo (raw-mode TTY), or one line from piped stdin. */
export async function promptHidden(question: string, io: PromptIO = defaultIO()): Promise<string> {
  io.output.write(question);
  if (io.input.isTTY && io.input.setRawMode) return readHiddenTty(io);
  const line = await readLine(io);
  io.output.write("\n");
  return line;
}

/** Reads a visible line. */
export async function promptLine(question: string, io: PromptIO = defaultIO()): Promise<string> {
  io.output.write(question);
  return io.input.isTTY ? readLineTty(io) : readLine(io);
}

export async function confirm(question: string, io: PromptIO = defaultIO()): Promise<boolean> {
  const answer = (await promptLine(`${question} [y/N] `, io)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
