import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../doctor/checks.js";
import type { ConfigProblem } from "../../config/load.js";
import { createPrompter, runSetup, type Prompter, type SetupSteps } from "./setup.js";

const fail = (title: string, fix?: string): CheckResult => ({ id: title, title, status: "fail", detail: "missing", ...(fix ? { fix } : {}) });
const pass: CheckResult = { id: "ok", title: "ok", status: "pass", detail: "fine" };

function steps(over: Partial<SetupSteps> = {}, answers: { confirm?: boolean[]; agent?: string } = {}): { steps: SetupSteps; said: string[]; saved: string[]; actions: string[] } {
  const said: string[] = [];
  const saved: string[] = [];
  const actions: string[] = [];
  const confirms = [...(answers.confirm ?? [true, true, false])];
  const prompt: Prompter = {
    confirm: async () => confirms.shift() ?? false,
    choose: async (_q, _options, fallback) => answers.agent ?? fallback,
    text: async (_q, fallback) => fallback,
  };
  return {
    said,
    saved,
    actions,
    steps: {
      say: (t) => said.push(t),
      prompt,
      problems: () => [pass],
      agentProblems: () => [pass],
      probe: async () => [pass],
      savedAgent: () => undefined,
      saveAgent: (a) => saved.push(a),
      vault: async () => ({ initialized: false }),
      createVault: async () => (actions.push("vault"), true),
      serviceSupported: true,
      installService: async () => (actions.push("service"), { unitFile: "/u/penny-cua.service", running: true, notes: ["Enabled lingering."] }),
      createToken: async (name) => (actions.push(`token:${name}`), { token: "pc_abc", url: "http://127.0.0.1:8787" }),
      agentNames: ["command-code", "opencode"],
      defaultAgent: "command-code",
      configFile: "/h/config.json",
      configProblems: () => [],
      setConfig: () => ({ ok: true }),
      removeConfig: () => undefined,
      setAsideConfig: () => "/h/config.json.bak",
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
    const t = steps({ vault: async () => ({ initialized: true, protection: "passphrase" }) }, { confirm: [true, false] });
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain("service.env");
  });
});

describe("runSetup with a broken configuration", () => {
  const problem = (path: string[], message: string, source: ConfigProblem["source"] = "file"): ConfigProblem => ({ path, message, source });

  /** Steps whose problems clear as keys are fixed, the way the real command reloads the file. */
  function repairable(initial: ConfigProblem[], answers: string[], opts: { reject?: string[]; interactive?: boolean } = {}) {
    let open = [...initial];
    const calls: string[] = [];
    const asked: string[] = [];
    const base = steps({
      configProblems: () => open,
      setConfig: (path, answer) => {
        calls.push(`set ${path.join(".")}=${answer}`);
        if (opts.reject?.includes(answer)) return { ok: false, message: `bad value ${answer}` };
        open = open.filter((p) => p.path.join(".") !== path.join("."));
        return { ok: true };
      },
      removeConfig: (path) => {
        calls.push(`remove ${path.join(".")}`);
        open = open.filter((p) => p.path.join(".") !== path.join("."));
      },
      setAsideConfig: () => (calls.push("aside"), (open = []), "/h/config.json.bak"),
    });
    const queue = [...answers];
    base.steps.prompt = { ...base.steps.prompt, interactive: opts.interactive ?? true, text: async (q) => (asked.push(q), queue.shift() ?? ""), confirm: async () => (queue.shift() ?? "y") === "y" };
    return { ...base, calls, asked };
  }

  it("shows the bad key, asks for a new value, and carries on once it is fixed", async () => {
    const t = repairable([problem(["server", "publicUrl"], "use https://pc.example.com")], ["pc.aravhawk.com"]);
    const result = await runSetup(t.steps);
    expect(t.calls).toEqual(["set server.publicUrl=pc.aravhawk.com"]);
    expect(t.said.join("\n")).toContain("✘ server.publicUrl: use https://pc.example.com");
    expect(t.asked[0]).toContain("New value for server.publicUrl");
    expect(result.blocked).toBeUndefined();
    expect(t.saved).toEqual(["command-code"]);
  });

  it("keeps asking while the answer is refused, and a blank answer removes the key", async () => {
    const t = repairable([problem(["server", "port"], "expected number"), problem(["limits", "maxSteps"], "too small")], ["abc", "99999", "9000", ""], { reject: ["abc", "99999"] });
    await runSetup(t.steps);
    expect(t.calls).toEqual(["set server.port=abc", "set server.port=99999", "set server.port=9000", "remove limits.maxSteps"]);
    expect(t.said.join("\n")).toContain("bad value 99999");
  });

  it("without a person to ask it stops and names the key and the file, writing nothing", async () => {
    const t = repairable([problem(["server", "port"], "expected number")], [], { interactive: false });
    const result = await runSetup(t.steps);
    expect(result.blocked).toContain("Fix server.port in /h/config.json");
    expect(t.calls).toEqual([]);
    expect(t.saved).toEqual([]);
  });

  it("does not try to rewrite a bad environment variable into the config", async () => {
    const t = repairable([problem(["PENNY_CUA_HEADLESS"], "must be 1, true, 0, false or auto", "env")], []);
    const result = await runSetup(t.steps);
    expect(result.blocked).toContain("PENNY_CUA_HEADLESS comes from the environment");
    expect(t.calls).toEqual([]);
  });

  it("offers to move an unreadable file aside, and stops if declined", async () => {
    const accepted = repairable([problem(["(file)"], "cannot be read")], ["y"]);
    expect((await runSetup(accepted.steps)).blocked).toBeUndefined();
    expect(accepted.calls).toEqual(["aside"]);

    const declined = repairable([problem(["(file)"], "cannot be read")], ["n"]);
    expect((await runSetup(declined.steps)).blocked).toContain("Repair /h/config.json by hand");
    expect(declined.calls).toEqual([]);
  });
});

describe("createPrompter", () => {
  function prompter(answers: string[]) {
    const said: string[] = [];
    const asked: string[] = [];
    return { said, asked, prompt: createPrompter(async (q) => (asked.push(q), answers.shift() ?? ""), (s) => said.push(s)) };
  }

  it("asks again after an answer that is neither yes nor no", async () => {
    const { prompt, said } = prompter(["maybe", "yse", "NO"]);
    expect(await prompt.confirm("Install?", true)).toBe(false);
    expect(said).toEqual(["  Please answer y or n.", "  Please answer y or n."]);
  });

  it("accepts yes, y, no, n and blank (the default)", async () => {
    const { prompt } = prompter(["yes", "n", ""]);
    expect([await prompt.confirm("a", false), await prompt.confirm("b", true), await prompt.confirm("c", true)]).toEqual([true, false, true]);
  });

  it("does not silently pick the default agent for a typo", async () => {
    const { prompt, said } = prompter(["opncode", "OpenCode"]);
    expect(await prompt.choose("Agent?", ["command-code", "opencode"], "command-code")).toBe("opencode");
    expect(said[0]).toContain("Choose one of: command-code, opencode");
  });

  it("takes a number from the list and the default for blank", async () => {
    const { prompt } = prompter(["2", ""]);
    expect(await prompt.choose("Agent?", ["command-code", "opencode"], "command-code")).toBe("opencode");
    expect(await prompt.choose("Agent?", ["command-code", "opencode"], "command-code")).toBe("command-code");
  });

  it("re-asks for text the validator refuses, and gives up after repeated nonsense", async () => {
    const check = (a: string) => (a.length <= 5 ? undefined : "too long");
    const { prompt, said } = prompter(["far too long", "short"]);
    expect(await prompt.text("Name?", "x", check)).toBe("short");
    expect(said).toEqual(["  ✘ too long"]);
    const stuck = prompter(Array(10).fill("far too long"));
    await expect(stuck.prompt.text("Name?", "x", check)).rejects.toThrow(/too many unusable answers/);
  });
});

describe("runSetup token name", () => {
  it("asks the prompter to validate the client name", async () => {
    let validate: ((answer: string) => string | undefined) | undefined;
    const t = steps({}, { confirm: [true, true, true] });
    t.steps.prompt = { ...t.steps.prompt, text: async (_q, fallback, v) => ((validate = v), fallback) };
    await runSetup(t.steps);
    expect(validate?.("")).toBeDefined();
    expect(validate?.("x".repeat(81))).toBeDefined();
    expect(validate?.("my agent")).toBeUndefined();
  });
});
