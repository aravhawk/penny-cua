import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../doctor/checks.js";
import type { ConfigIssue } from "../../config/load.js";
import { runSetup, type Prompter, type SetupSteps } from "./setup.js";

const fail = (title: string, fix?: string): CheckResult => ({ id: title, title, status: "fail", detail: "missing", ...(fix ? { fix } : {}) });
const pass: CheckResult = { id: "ok", title: "ok", status: "pass", detail: "fine" };

function steps(over: Partial<SetupSteps> = {}, answers: { confirm?: boolean[]; agent?: string; text?: Record<string, string[]> } = {}): { steps: SetupSteps; said: string[]; saved: string[]; actions: string[]; written: Array<{ path: string[]; text: string | undefined }> } {
  const said: string[] = [];
  const saved: string[] = [];
  const actions: string[] = [];
  const confirms = [...(answers.confirm ?? [true, false, true])];
  const written: Array<{ path: string[]; text: string | undefined }> = [];
  const texts = Object.fromEntries(Object.entries(answers.text ?? {}).map(([k, v]) => [k, [...v]]));
  const prompt: Prompter = {
    confirm: async () => confirms.shift() ?? false,
    choose: async (_q, _options, fallback) => answers.agent ?? fallback,
    text: async (q, fallback) => Object.entries(texts).find(([k]) => q.includes(k))?.[1].shift() ?? fallback,
  };
  return {
    said,
    saved,
    actions,
    written,
    steps: {
      say: (t) => said.push(t),
      prompt,
      configIssues: [],
      setConfigValue: (path, text) => (written.push({ path, text }), []),
      discardConfig: () => actions.push("discard"),
      publicUrl: undefined,
      problems: () => [pass],
      agentProblems: () => [pass],
      probe: async () => [pass],
      savedAgent: () => undefined,
      saveAgent: (a) => saved.push(a),
      vault: async () => ({ initialized: false }),
      createVault: async () => (actions.push("vault"), true),
      serviceEnvFile: "/home/pi/.penny-cua/service.env",
      serviceSupported: true,
      installService: async () => (actions.push("service"), { unitFile: "/u/penny-cua.service", running: true, notes: ["Enabled lingering."] }),
      createToken: async (name) => (actions.push(`token:${name}`), { token: "pc_abc", url: "http://127.0.0.1:8787" }),
      agentNames: ["command-code", "opencode"],
      defaultAgent: "command-code",
      ...over,
    },
  };
}

describe("runSetup", () => {
  it("walks through agent, vault and service and leaves out the token unless asked", async () => {
    const t = steps();
    const result = await runSetup(t.steps);
    expect(result).toMatchObject({ agent: "command-code", vault: "created", service: "installed", token: false });
    expect(t.saved).toEqual(["command-code"]);
    expect(t.actions).toEqual(["vault", "service"]);
    expect(t.said.join("\n")).toContain("penny-cua run");
  });

  it("creates a client token when asked and prints it once", async () => {
    const t = steps({}, { confirm: [true, true, true] });
    const result = await runSetup(t.steps);
    expect(result.token).toBe(true);
    expect(t.actions).toContain("token:my-agent");
    expect(t.said.join("\n")).toContain("pc_abc");
  });

  it("stops with a fix when the machine is missing something", async () => {
    const t = steps({ problems: () => [fail("Chromium/Chrome", "sudo apt install chromium")] });
    const result = await runSetup(t.steps);
    expect(result.blocked).toContain("run penny-cua setup again");
    expect(t.said.join("\n")).toContain("sudo apt install chromium");
    expect(t.actions).toEqual([]);
  });

  it("stops when the agent is installed but not logged in, without saving it", async () => {
    const t = steps({ probe: async () => [fail("Agent authentication", "cmd login")] });
    const result = await runSetup(t.steps);
    expect(result.blocked).toBe("cmd login");
    expect(t.saved).toEqual([]);
  });

  it("keeps an existing vault and skips the service where unsupported", async () => {
    const t = steps({ vault: async () => ({ initialized: true, protection: "keyfile" }), serviceSupported: false }, { confirm: [false] });
    const result = await runSetup(t.steps);
    expect(result).toMatchObject({ vault: "kept", service: "unsupported" });
    expect(t.actions).toEqual([]);
  });

  it("reports a failed service install without aborting", async () => {
    const t = steps({ installService: async () => { throw new Error("no user systemd"); } });
    const result = await runSetup(t.steps);
    expect(result.service).toBe("failed");
    expect(t.said.join("\n")).toContain("no user systemd");
  });

  it("warns that a background service cannot prompt for a vault passphrase", async () => {
    const t = steps({ vault: async () => ({ initialized: true, protection: "passphrase" }) }, { confirm: [false, true] });
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain("/home/pi/.penny-cua/service.env");
  });

  it("asks for the public address before the service starts, so the service picks it up", async () => {
    const order: string[] = [];
    const t = steps({ setConfigValue: (path) => (order.push(path.join(".")), []), installService: async () => (order.push("service"), { unitFile: "/u", running: true, notes: [] }) }, { confirm: [true, true, true], text: { "Public address": ["penny.example.com"] } });
    await runSetup(t.steps);
    expect(order).toEqual(["server.publicUrl", "service"]);
  });

  it("says that an environment variable must be fixed outside setup and carries on", async () => {
    const t = steps({ configIssues: [{ path: [], env: "PENNY_CUA_HEADLESS", message: "must be 1, true, 0, false or auto" }] });
    const result = await runSetup(t.steps);
    expect(result.blocked).toBeUndefined();
    expect(t.said.join("\n")).toContain("environment variable PENNY_CUA_HEADLESS");
    expect(t.actions).not.toContain("discard");
  });

  describe("the public address", () => {
    const ask = { confirm: [true, true, true] };

    it("turns a bare host into an https URL before saving it", async () => {
      const t = steps({}, { ...ask, text: { "Public address": ["penny.example.com"] } });
      await runSetup(t.steps);
      expect(t.written).toEqual([{ path: ["server", "publicUrl"], text: "https://penny.example.com" }]);
      expect(t.actions).toContain("token:my-agent");
    });

    it("asks again after something that is not a web address, and never saves it", async () => {
      const t = steps({}, { ...ask, text: { "Public address": ["not a url", "ftp://nope", "https://ok.example.com/"] } });
      await runSetup(t.steps);
      expect(t.written).toEqual([{ path: ["server", "publicUrl"], text: "https://ok.example.com" }]);
      expect(t.said.join("\n")).toContain('"not a url" contains spaces');
    });

    it("asks again when the value is rejected on save", async () => {
      const t = steps({ setConfigValue: (path, text) => (text === "https://bad.example.com" ? [{ path, message: "refused" }] : []) }, { ...ask, text: { "Public address": ["bad.example.com", "good.example.com"] } });
      await runSetup(t.steps);
      expect(t.said.join("\n")).toContain("server.publicUrl: refused");
    });

    it("gives up after a few bad answers without exiting and still makes the token", async () => {
      const t = steps({}, { ...ask, text: { "Public address": ["a b", "c d", "e f", "g h"] } });
      const result = await runSetup(t.steps);
      expect(t.written).toEqual([]);
      expect(result.token).toBe(true);
    });

    it("leaves the address alone when it is left blank", async () => {
      const t = steps({}, ask);
      await runSetup(t.steps);
      expect(t.written).toEqual([]);
    });
  });

  describe("the client token", () => {
    it("asks for the name again when it is empty or too long", async () => {
      const t = steps({}, { confirm: [true, true, true], text: { "Name for this client": ["   ", "x".repeat(81), "laptop"] } });
      const result = await runSetup(t.steps);
      expect(result.token).toBe(true);
      expect(t.actions).toContain("token:laptop");
      expect(t.said.join("\n")).toContain("1 to 80 characters");
    });

    it("reports a token failure and carries on instead of throwing", async () => {
      const t = steps({ createToken: async () => { throw new Error("disk full"); } }, { confirm: [true, true, true] });
      const result = await runSetup(t.steps);
      expect(result.token).toBe(false);
      expect(result.blocked).toBeUndefined();
      expect(t.said.join("\n")).toContain("disk full");
    });
  });

  describe("an existing config with invalid keys", () => {
    const issue: ConfigIssue = { path: ["server", "port"], message: "Expected number, received string" };

    it("names the key and saves a corrected value", async () => {
      const t = steps({ configIssues: [issue] }, { text: { "server.port": ["8787"] } });
      await runSetup(t.steps);
      expect(t.said.join("\n")).toContain("server.port: Expected number");
      expect(t.written).toEqual([{ path: ["server", "port"], text: "8787" }]);
      expect(t.said.join("\n")).toContain("✔ server.port saved");
    });

    it("asks again when the corrected value is still invalid", async () => {
      const t = steps({ configIssues: [issue], setConfigValue: (path, text) => (text === "abc" ? [{ path, message: "still bad" }] : []) }, { text: { "server.port": ["abc", "9000"] } });
      await runSetup(t.steps);
      expect(t.said.join("\n")).toContain("server.port: still bad");
      expect(t.said.join("\n")).toContain("✔ server.port saved");
    });

    it("keeps the setting untouched when skipped and removing is declined, then carries on", async () => {
      const t = steps({ configIssues: [issue] }, { confirm: [false, true, false, true] });
      const result = await runSetup(t.steps);
      expect(t.written).toEqual([]);
      expect(result.blocked).toBeUndefined();
      expect(result.service).toBe("installed");
      expect(t.said.join("\n")).toContain("stays ignored");
    });

    it("removes the key when asked to", async () => {
      const t = steps({ configIssues: [issue] }, { confirm: [true, true, false, true] });
      await runSetup(t.steps);
      expect(t.written).toEqual([{ path: ["server", "port"], text: undefined }]);
    });

    it("offers to move an unreadable file aside, and stops if that is declined", async () => {
      const broken: ConfigIssue = { path: [], message: "not valid JSON" };
      const moved = steps({ configIssues: [broken] }, { confirm: [true, true, true, false] });
      await runSetup(moved.steps);
      expect(moved.actions[0]).toBe("discard");
      const kept = steps({ configIssues: [broken] }, { confirm: [false] });
      const result = await runSetup(kept.steps);
      expect(result.blocked).toContain("config file");
      expect(kept.actions).toEqual([]);
    });
  });
});
