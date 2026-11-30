import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_BINARY, makeFakeLink, type FakeLink } from "../../tests/helpers/link.js";
import { configSchema } from "../config/schema.js";
import { paths } from "../config/paths.js";
import { LinkCli, runLink } from "./link-cli.js";
import { describeLimits, setupPayments } from "./setup.js";

let home: string;
let fl: FakeLink;
let said: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-paysetup-"));
  said = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  fl?.cleanup();
});

const config = () => configSchema.parse({ home });
const say = (line: string) => void said.push(line);
const writeSession = () => {
  const file = paths(home).linkAuthFile;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}");
};

describe("setupPayments", () => {
  it("signs in with payment scope only, shows the URL and phrase, waits for the person and reports the limits", async () => {
    fl = makeFakeLink({ authenticated: false });
    writeSession();
    const res = await setupPayments({ config: config(), say, link: fl.cli });
    expect(res).toEqual({ status: "connected" });
    const text = said.join("\n");
    expect(text).toContain("https://link.com/device");
    expect(text).toContain("blue-otter-seven");
    expect(text).toContain("Limits: 500.00 per payment, 500.00 left today");
    expect(fl.callsTo("auth", "login")[0]).toEqual(expect.arrayContaining(["--client-name", "penny-cua", "--no-financial-insights"]));
    expect(fl.callsTo("auth", "login")[0]).not.toContain("--no-agentic-payments");
    expect(fl.callsTo("auth", "status").some((a) => a.includes("--interval"))).toBe(true);
  });

  it("keeps an existing login without starting another", async () => {
    fl = makeFakeLink();
    writeSession();
    expect(await setupPayments({ config: config(), say, link: fl.cli })).toEqual({ status: "connected" });
    expect(fl.callsTo("auth", "login")).toEqual([]);
    expect(said.join("\n")).toContain("Already signed in");
  });

  it("says so when the person has not approved yet", async () => {
    fl = makeFakeLink({ authenticated: false, authAfterPolls: 99 });
    const res = await setupPayments({ config: config(), say, link: fl.cli });
    expect(res.status).toBe("pending");
    expect(res.detail).toMatch(/Run penny-cua payments setup again/);
  });

  it("installs link-cli when it is missing, then continues", async () => {
    fl = makeFakeLink();
    writeSession();
    let installed = false;
    const link = new LinkCli({
      binary: FAKE_BINARY,
      authFile: fl.authFile,
      env: { ...process.env, FAKE_LINK_STATE: join(fl.dir, "state.json") },
      run: async (binary, args, opts) => (installed ? runLink(binary, args, opts) : { code: null, stdout: "", stderr: "spawn link-cli ENOENT" }),
    });
    const res = await setupPayments({ config: config(), say, link, install: async () => void (installed = true) });
    expect(res).toEqual({ status: "connected" });
    expect(said.join("\n")).toMatch(/Installing @stripe\/link-cli.*\n.*link-cli 1.6.0/s);
  });

  it("reports an install that fails or does not run", async () => {
    const missing = new LinkCli({ binary: "/nonexistent/link-cli", authFile: "/tmp/penny-none/a.json" });
    expect(await setupPayments({ config: config(), say, link: missing, install: async () => { throw new Error("npm exploded"); } })).toEqual({ status: "failed", detail: "npm exploded" });
    expect((await setupPayments({ config: config(), say, link: missing, install: async () => undefined })).detail).toMatch(/does not run.*npm install -g @stripe\/link-cli/);
  });

  it("warns about accounts outside the US and Canada", async () => {
    fl = makeFakeLink({ userInfo: { address: { country: "de" } } });
    writeSession();
    expect((await setupPayments({ config: config(), say, link: fl.cli })).status).toBe("connected");
    expect(said.join("\n")).toMatch(/US and Canadian accounts only; this account is in DE/);
  });

  it("warns when link-cli's login file is not where tasks look", async () => {
    fl = makeFakeLink();
    await setupPayments({ config: config(), say, link: fl.cli });
    expect(said.join("\n")).toMatch(/tasks will not offer payments/);
  });
});

describe("describeLimits", () => {
  it("formats what Link reports and nothing else", () => {
    expect(describeLimits({ limits: { perTransaction: 50000, dailyRemaining: 380000 } })).toBe("500.00 per payment, 3800.00 left today");
    expect(describeLimits({ limits: {} })).toBeUndefined();
    expect(describeLimits({})).toBeUndefined();
  });
});
