import { describe, expect, it } from "vitest";
import { fake } from "../../tests/helpers/fake.js";
import { detectKeychain, linuxKeychain, macKeychain, type ExecFn } from "./keychain.js";

function fakeExec(responses: Record<string, { code: number | null; stdout?: string; stderr?: string }> = {}) {
  const calls: { command: string; args: string[]; input?: string }[] = [];
  const exec: ExecFn = async (command, args, input) => {
    calls.push({ command, args, ...(input === undefined ? {} : { input }) });
    const res = responses[`${command} ${args[0]}`] ?? { code: 0 };
    return { code: res.code, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  };
  return { exec, calls };
}

const SECRET = Buffer.from(fake("master-key")).toString("base64");

describe("linux secret-tool keychain", () => {
  it("passes the secret on stdin, never in argv", async () => {
    const { exec, calls } = fakeExec();
    await linuxKeychain(exec).set("vault-abc", SECRET);
    expect(calls[0]?.command).toBe("secret-tool");
    expect(calls[0]?.input).toBe(SECRET);
    expect(JSON.stringify(calls[0]?.args)).not.toContain(SECRET);
    expect(calls[0]?.args).toEqual(["store", "--label", "penny-cua vault key", "service", "penny-cua", "account", "vault-abc"]);
  });
  it("reads trimmed values, maps misses to undefined and surfaces store failures", async () => {
    const hit = fakeExec({ "secret-tool lookup": { code: 0, stdout: SECRET + "\n" } });
    expect(await linuxKeychain(hit.exec).get("vault-abc")).toBe(SECRET);
    const miss = fakeExec({ "secret-tool lookup": { code: 1 } });
    expect(await linuxKeychain(miss.exec).get("vault-abc")).toBeUndefined();
    const bad = fakeExec({ "secret-tool store": { code: 1, stderr: "no daemon" } });
    await expect(linuxKeychain(bad.exec).set("vault-abc", SECRET)).rejects.toThrow(/no daemon/);
  });
  it("rejects account names that could smuggle arguments", async () => {
    await expect(linuxKeychain(fakeExec().exec).get("a b; rm")).rejects.toThrow(/account/);
  });
});

describe("macOS keychain", () => {
  it("adds through `security -i` stdin and verifies by reading back", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const exec: ExecFn = async (_c, args, input) => {
      calls.push({ args, ...(input === undefined ? {} : { input }) });
      return args[0] === "find-generic-password" ? { code: 0, stdout: SECRET + "\n", stderr: "" } : { code: 0, stdout: "", stderr: "" };
    };
    await macKeychain(exec).set("vault-abc", SECRET);
    expect(calls[0]?.args).toEqual(["-i"]);
    expect(calls[0]?.input).toBe(`add-generic-password -U -s penny-cua -a vault-abc -w ${SECRET}\n`);
    expect(calls.flatMap((c) => c.args).join(" ")).not.toContain(SECRET);
  });
  it("fails when read-back does not match", async () => {
    const exec: ExecFn = async () => ({ code: 44, stdout: "", stderr: "not found" });
    await expect(macKeychain(exec).set("vault-abc", SECRET)).rejects.toThrow(/did not store/);
  });
});

describe("detectKeychain", () => {
  it("uses the Secret Service on Linux when the probe is clean", async () => {
    expect((await detectKeychain({ platform: "linux", exec: fakeExec({ "secret-tool lookup": { code: 1 } }).exec }))?.name).toMatch(/Secret Service/);
  });
  it("returns undefined without a session bus or binary and on unsupported platforms", async () => {
    expect(await detectKeychain({ platform: "linux", exec: fakeExec({ "secret-tool lookup": { code: 1, stderr: "Cannot autolaunch D-Bus" } }).exec })).toBeUndefined();
    const missing: ExecFn = async () => {
      throw Object.assign(new Error("spawn secret-tool ENOENT"), { code: "ENOENT" });
    };
    expect(await detectKeychain({ platform: "linux", exec: missing })).toBeUndefined();
    expect(await detectKeychain({ platform: "win32", exec: fakeExec().exec })).toBeUndefined();
  });
  it("detects macOS when security runs", async () => {
    expect((await detectKeychain({ platform: "darwin", exec: fakeExec().exec }))?.name).toBe("macOS Keychain");
  });
});
