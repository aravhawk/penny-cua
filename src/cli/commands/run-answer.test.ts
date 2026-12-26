import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createHarness } from "../../../tests/helpers/engine-harness.js";
import { tsxImportUrl } from "../../../tests/helpers/mock-acp-agent.js";
import { createProgram } from "../program.js";

it("prints a usable tasks answer command when run cannot prompt on the terminal", async () => {
  const h = createHarness({
    script: { turns: [[{ call: "penny.ask_human", args: { kind: "text", prompt: "Order number?" } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
  });
  try {
    await h.engine.start();
    const cli = fileURLToPath(new URL("../main.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", tsxImportUrl(), cli, "--home", h.home, "run", "--no-interactive", "test"], { timeout: 15_000 });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stderr });
    try {
      let hint: string | undefined;
      for await (const line of lines) {
        hint = /answer with: penny-cua (.*)/.exec(line)?.[1];
        if (hint) break;
      }
      expect(hint).toMatch(/^tasks answer \S+ .*--question \S+/);
      const args = hint!.replace("<value>", "A-1234").split(" ");
      await createProgram().exitOverride().parseAsync(["node", "penny-cua", "--home", h.home, ...args]);
      expect(await closed).toEqual([0, null]);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  } finally {
    await h.stop();
    h.cleanup();
  }
});
