import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeFakeLink, type FakeLink } from "../../../tests/helpers/link.js";
import type { LoadedConfig } from "../../config/load.js";
import { configSchema, type ConfigInput } from "../../config/schema.js";
import { paths } from "../../config/paths.js";
import { LinkCli } from "../../payments/link-cli.js";
import { register } from "./payments.js";

let home: string;
let lines: string[];
let fl: FakeLink;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-paycli-"));
  lines = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  fl?.cleanup();
});

async function run(args: string[], link: LinkCli, extra: ConfigInput = {}): Promise<string> {
  const config = configSchema.parse({ home, ...extra });
  const program = new Command().exitOverride();
  register(program, () => ({ config, paths: paths(home) }) as LoadedConfig, (l) => lines.push(l), { link, install: async () => undefined });
  lines.length = 0;
  await program.parseAsync(["node", "penny-cua", "payments", ...args]);
  return lines.join("\n");
}

describe("penny-cua payments", () => {
  it("setup signs in and says every payment still needs approval", async () => {
    fl = makeFakeLink({ authenticated: false }, { authFile: paths(home).linkAuthFile });
    const out = await run(["setup"], fl.cli);
    expect(out).toContain("https://link.com/device");
    expect(out).toMatch(/every payment still needs your approval in the Link app/);
  });

  it("setup fails with the reason when sign-in is not confirmed", async () => {
    fl = makeFakeLink({ authenticated: false, authAfterPolls: 99 });
    await expect(run(["setup"], fl.cli)).rejects.toMatchObject({ code: "payments_setup", message: expect.stringContaining("Not confirmed yet") });
  });

  it("status shows the version, account, limits and test mode", async () => {
    fl = makeFakeLink();
    const out = await run(["status"], fl.cli, { payments: { test: true } });
    expect(out).toContain("link-cli: 1.6.0 (test mode: nothing is charged)");
    expect(out).toContain("Link: signed in");
    expect(out).toContain("Account country: US");
    expect(out).toContain("Limits: 500.00 per payment, 500.00 left today");
  });

  it("status explains a missing install and a missing login", async () => {
    expect(await run(["status"], new LinkCli({ binary: "/nonexistent/link-cli", authFile: "/tmp/penny-none/a.json" }))).toMatch(/not installed.*penny-cua payments setup/);
    fl = makeFakeLink({ authenticated: false });
    expect(await run(["status"], fl.cli)).toMatch(/not signed in.*penny-cua payments setup/);
  });

  it("logout signs out and removes penny-cua's login file", async () => {
    const authFile = paths(home).linkAuthFile;
    fl = makeFakeLink({}, { authFile });
    mkdirSync(dirname(authFile), { recursive: true });
    writeFileSync(authFile, "{}");
    expect(await run(["logout"], fl.cli)).toMatch(/Signed out of Link/);
    expect(existsSync(authFile)).toBe(false);
    expect(fl.state()["authenticated"]).toBe(false);
  });
});
