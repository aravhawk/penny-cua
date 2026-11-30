import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { checkPort, nextFreePort, parsePort, portHolder } from "./port.js";

describe("parsePort", () => {
  it("takes whole ports from 1 to 65535 only", () => {
    expect(parsePort(" 8787 ")).toEqual({ ok: true, port: 8787 });
    for (const bad of ["", "0", "65536", "80.5", "-1", "abc", "1e3"]) expect(parsePort(bad).ok).toBe(false);
  });
});

describe("checkPort and nextFreePort", () => {
  it("sees a port something is listening on, and skips past it", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const busy = (holder.address() as { port: number }).port;
    try {
      expect(await checkPort(busy, "127.0.0.1")).toEqual({ ok: false, reason: `port ${busy} is already in use on 127.0.0.1` });
      const next = await nextFreePort(busy, (p) => checkPort(p, "127.0.0.1"));
      expect(next).toBeGreaterThan(busy);
      expect((await checkPort(next, "127.0.0.1")).ok).toBe(true);
    } finally {
      holder.close();
    }
  });
});

const reply = (stdout: string) => async () => ({ code: 0, stdout, stderr: "" });

describe("portHolder", () => {
  it("reads the process from ss output", async () => {
    const holder = await portHolder(8787, reply(`LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=${process.pid},fd=19))\n`));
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
