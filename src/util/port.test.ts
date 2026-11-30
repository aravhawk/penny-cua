import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { isPortFree, nextFreePort, portHolder } from "./port.js";

const reply = (stdout: string) => async () => ({ code: 0, stdout, stderr: "" });

describe("isPortFree", () => {
  it("is false while something listens on the port and true after it stops", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    expect(await isPortFree("127.0.0.1", port)).toBe(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await isPortFree("127.0.0.1", port)).toBe(true);
  });
});

describe("nextFreePort", () => {
  it("skips taken ports and gives up after the search window", async () => {
    expect(await nextFreePort("h", 8788, async (_h, p) => p >= 8790)).toBe(8790);
    expect(await nextFreePort("h", 8788, async () => false, 5)).toBeUndefined();
    expect(await nextFreePort("h", 65534, async () => true)).toBe(65535);
    expect(await nextFreePort("h", 65535, async () => true)).toBeUndefined();
  });
});

describe("portHolder", () => {
  it("reads the process from ss output", async () => {
    const holder = await portHolder(8787, reply('LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=${process.pid},fd=19))\n'.replace("${process.pid}", String(process.pid))));
    expect(holder).toContain(`(pid ${process.pid})`);
  });

  it("falls back to lsof", async () => {
    const exec = async (command: string) => ({ code: 0, stdout: command === "ss" ? "" : `p${process.pid}\ncnode\n`, stderr: "" });
    expect(await portHolder(8787, exec)).toContain(`(pid ${process.pid})`);
  });

  it("is undefined when neither tool can tell", async () => {
    expect(await portHolder(8787, reply(""))).toBeUndefined();
  });
});
