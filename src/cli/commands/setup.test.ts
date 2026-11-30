import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../doctor/checks.js";
import type { ConfigIssue } from "../../config/load.js";
import { runSetup, type Prompter, type SetupSteps } from "./setup.js";

const fail = (title: string, fix?: string): CheckResult => ({ id: title, title, status: "fail", detail: "missing", ...(fix ? { fix } : {}) });
const pass: CheckResult = { id: "ok", title: "ok", status: "pass", detail: "fine" };

function steps(over: Partial<SetupSteps> = {}, answers: { confirm?: boolean[]; agent?: string; text?: Record<string, string[]>; choose?: Record<string, string>; secrets?: Array<string | undefined> } = {}): { steps: SetupSteps; asked: string[]; said: string[]; saved: string[]; actions: string[]; written: Array<{ path: string[]; text: string | undefined }> } {
  const said: string[] = [];
  const saved: string[] = [];
  const actions: string[] = [];
  const confirms = [...(answers.confirm ?? [true, false, true])];
  const written: Array<{ path: string[]; text: string | undefined }> = [];
  const secrets: Array<string | undefined> = [...(answers.secrets ?? [])];
  const asked: string[] = [];
  const texts = Object.fromEntries(Object.entries(answers.text ?? {}).map(([k, v]) => [k, [...v]]));
  const prompt: Prompter = {
    confirm: async () => confirms.shift() ?? false,
    choose: async (q, _options, fallback) => Object.entries(answers.choose ?? {}).find(([k]) => q.includes(k))?.[1] ?? answers.agent ?? fallback,
    secret: async (q) => (asked.push(q), secrets.shift()),
    text: async (q, fallback) => Object.entries(texts).find(([k]) => q.includes(k))?.[1].shift() ?? fallback,
  };
  return {
    asked,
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
      createVault: async () => (actions.push("vault"), { created: true }),
      paymentsConnected: async () => false,
      setupPayments: async () => (actions.push("payments"), { status: "connected" }),
      serviceEnvFile: "/home/pi/.penny-cua/service.env",
      keychainReachable: false,
      storeVaultPassphrase: async (p) => (actions.push(`env:${p}`), p === "right-pass" ? undefined : "That passphrase does not open the vault."),
      vaultToKeyfile: async (p) => (actions.push(`keyfile:${p ?? ""}`), p === "wrong" ? "That passphrase does not open the vault." : undefined),
      serviceSupported: true,
      installService: async () => (actions.push("service"), { unitFile: "/u/penny-cua.service", running: true, notes: ["Enabled lingering."] }),
      createToken: async (name) => (actions.push(`token:${name}`), { token: "pc_abc", url: "http://127.0.0.1:8787" }),
      agentNames: ["command-code", "opencode"],
      defaultAgent: "command-code",
      serverPort: 8787,
      portAvailable: async () => ({ ok: true }),
      tunnelTarget: (port) => `http://127.0.0.1:${port}`,
      ...over,
    },
  };
}

describe("runSetup payments step", () => {
  it("is skipped by default and says how to do it later", async () => {
    const t = steps();
    const result = await runSetup(t.steps);
    expect(result.payments).toBe("later");
    expect(t.actions).not.toContain("payments");
    expect(t.said.join("\n")).toMatch(/4\/7 Payments\n {2}Later. Run penny-cua payments setup any time/);
  });

  it("sets up Link when the person says now", async () => {
    const t = steps({}, { choose: { "Stripe Link": "now" } });
    const result = await runSetup(t.steps);
    expect(result.payments).toBe("connected");
    expect(t.actions).toEqual(["vault", "payments", "service"]);
  });

  it("keeps going and explains how to retry when Link sign-in does not finish", async () => {
    const t = steps({ setupPayments: async () => ({ status: "pending", detail: "Not confirmed yet." }) }, { choose: { "Stripe Link": "now" } });
    const result = await runSetup(t.steps);
    expect(result.payments).toBe("pending");
    expect(result.service).toBe("installed");
    expect(t.said.join("\n")).toMatch(/Not confirmed yet.\n {4}penny-cua payments setup tries again/);
  });

  it("does not ask when Link is already signed in", async () => {
    const t = steps({ paymentsConnected: async () => true });
    const result = await runSetup(t.steps);
    expect(result.payments).toBe("connected");
    expect(t.said.join("\n")).toContain("Link is already signed in");
    expect(t.actions).not.toContain("payments");
  });
});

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

  it("reports when the service started without its HTTP server", async () => {
    const t = steps({ installService: async () => ({ unitFile: "/u", running: true, notes: [], httpError: "port 8788 is already in use" }) });
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain("HTTP/MCP server did not start: port 8788 is already in use");
  });

  describe("a vault the service cannot open", () => {
    const passphrase = { vault: async () => ({ initialized: true, protection: "passphrase" }) };
    const service = { confirm: [false, true] };

    it("stores the passphrase for the service before it starts", async () => {
      const t = steps(passphrase, { ...service, secrets: ["right-pass"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("service.env");
      expect(t.actions).toEqual(["env:right-pass", "service"]);
      expect(t.said.join("\n")).toContain("saved to /home/pi/.penny-cua/service.env (mode 600)");
    });

    it("asks again after a wrong passphrase", async () => {
      const t = steps(passphrase, { ...service, secrets: ["nope", "right-pass"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("service.env");
      expect(t.said.join("\n")).toContain("does not open the vault");
    });

    it("switches to a key file with a warning when asked", async () => {
      const t = steps(passphrase, { ...service, choose: { "open the vault": "keyfile" }, secrets: ["right-pass"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("keyfile");
      expect(t.actions).toEqual(["keyfile:right-pass", "service"]);
      expect(t.said.join("\n")).toContain("anyone who can read your home directory");
    });

    it("says plainly that the vault stays locked when nothing is chosen, and still installs", async () => {
      const t = steps(passphrase, service);
      const result = await runSetup(t.steps);
      expect(result).toMatchObject({ vaultUnlock: "locked", service: "installed" });
      expect(t.said.join("\n")).toContain("stays locked for the service");
      expect(t.actions).toEqual(["service"]);
    });

    it("does not ask about a key file vault", async () => {
      const t = steps({ vault: async () => ({ initialized: true, protection: "keyfile" }) }, service);
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("keyfile");
      expect(t.said.join("\n")).not.toContain("How should");
    });

    it("leaves a keychain vault alone where the service can reach the keychain, and offers a key file where it cannot", async () => {
      const reach = steps({ vault: async () => ({ initialized: true, protection: "keychain" }), keychainReachable: true }, service);
      expect((await runSetup(reach.steps)).vaultUnlock).toBe("keychain");
      const no = steps({ vault: async () => ({ initialized: true, protection: "keychain" }) }, { ...service, choose: { "open the vault": "keyfile" } });
      const result = await runSetup(no.steps);
      expect(result.vaultUnlock).toBe("keyfile");
      expect(no.actions).toEqual(["keyfile:", "service"]);
    });

    it("reads the protection of a vault that setup has just created", async () => {
      let created = false;
      const t = steps({ vault: async () => (created ? { initialized: true, protection: "passphrase" } : { initialized: false }), createVault: async () => ((created = true), { created: true }) }, { confirm: [true, false, true], secrets: ["right-pass"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("service.env");
    });

    it("reuses the passphrase chosen while creating the vault instead of asking again", async () => {
      let created = false;
      const t = steps({ vault: async () => (created ? { initialized: true, protection: "passphrase" } : { initialized: false }), createVault: async () => ((created = true), { created: true, passphrase: "right-pass" }) }, { confirm: [true, false, true] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("service.env");
      expect(t.asked).toEqual([]);
      expect(t.actions).toEqual(["env:right-pass", "service"]);
    });

    it("tells the person up front that the service will need the vault unlocked", async () => {
      const t = steps();
      await runSetup(t.steps);
      expect(t.said.join("\n")).toContain("will need this vault unlocked");
    });

    it("asks again when the passphrase is left empty, instead of skipping", async () => {
      const t = steps(passphrase, { ...service, secrets: ["", "", "right-pass"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("service.env");
      expect(t.asked).toHaveLength(3);
      expect(t.actions).toEqual(["env:right-pass", "service"]);
    });

    it("leaves the vault locked when the person types skip", async () => {
      const t = steps(passphrase, { ...service, secrets: ["", "skip"] });
      const result = await runSetup(t.steps);
      expect(result.vaultUnlock).toBe("locked");
      expect(t.actions).toEqual(["service"]);
    });

    it("leaves the vault locked on Ctrl-C", async () => {
      const t = steps(passphrase, { ...service, secrets: [undefined] });
      const result = await runSetup(t.steps);
      expect(result).toMatchObject({ vaultUnlock: "locked", service: "installed" });
      expect(t.said.join("\n")).toContain("stays locked for the service");
    });
  });

  it("warns that the token is a password", async () => {
    const t = steps({}, { confirm: [false, true, false] });
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain("Treat it like a password");
  });
});

describe("runSetup port", () => {
  const busy = (...ports: number[]) => async (port: number) => (ports.includes(port) ? { ok: false as const, reason: `port ${port} is already in use on 127.0.0.1` } : { ok: true as const });
  const portSteps = (over: Partial<SetupSteps>, text: string[] = []) => {
    const t = steps(over, { text: { Port: text } });
    return t;
  };

  it("offers the current port when it is free, keeps it, and writes nothing", async () => {
    const t = portSteps({});
    const result = await runSetup(t.steps);
    expect(result.port).toBe(8787);
    expect(t.written).toEqual([]);
  });

  it("offers the next free port when the current one is taken, and saves it on Enter", async () => {
    const asked: string[] = [];
    const t = steps({ portAvailable: busy(8787, 8788) });
    const ask = t.steps.prompt.text;
    t.steps.prompt.text = async (q, fallback) => (asked.push(`${q} [${fallback}]`), ask(q, fallback));
    const result = await runSetup(t.steps);
    expect(asked.find((q) => q.startsWith("Port"))).toMatch(/\[8789\]$/);
    expect(t.said.join("\n")).toContain("Port 8787 is taken on this machine; suggesting 8789");
    expect(result.port).toBe(8789);
    expect(t.written).toEqual([{ path: ["server", "port"], text: "8789" }]);
  });

  it("names the process that holds the current port", async () => {
    const holder = "node /home/pi/cc-mcp/dist/index.js (pid 812)";
    const t = steps({ portAvailable: async (port) => (port === 8787 ? { ok: false, reason: "port 8787 is already in use on 127.0.0.1", holder } : { ok: true }) });
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain(`Port 8787 is taken on this machine (by ${holder}); suggesting 8788`);
  });

  it("asks again for a port that is not a number or is in use", async () => {
    const t = portSteps({ portAvailable: busy(9000) }, ["abc", "9000", "9001"]);
    const result = await runSetup(t.steps);
    const said = t.said.join("\n");
    expect(said.match(/a port is a whole number from 1 to 65535/g)).toHaveLength(1);
    expect(said).toContain("port 9000 is already in use");
    expect(result.port).toBe(9001);
    expect(t.written).toEqual([{ path: ["server", "port"], text: "9001" }]);
  });

  it("falls back to the offered port after repeated bad answers", async () => {
    const t = portSteps({}, ["x", "y", "z"]);
    const result = await runSetup(t.steps);
    expect(result.port).toBe(8787);
    expect(t.said.join("\n")).toContain("Using 8787.");
  });

  it("--port skips the question, and a taken one stops before the service is touched", async () => {
    const ok = steps({ requestedPort: 9100 });
    expect((await runSetup(ok.steps)).port).toBe(9100);
    expect(ok.written).toEqual([{ path: ["server", "port"], text: "9100" }]);

    const taken = steps({ requestedPort: 9100, portAvailable: busy(9100) });
    const result = await runSetup(taken.steps);
    expect(result.blocked).toContain("--port: port 9100 is already in use");
    expect(taken.actions).not.toContain("service");
    expect(taken.written).toEqual([]);
  });

  it("points the tunnel line at the chosen port", async () => {
    const t = portSteps({ tunnelTarget: (port) => `http://127.0.0.1:${port}` }, ["9222"]);
    t.steps.prompt.confirm = (() => {
      const answers = [true, true, true];
      return async () => answers.shift() ?? false;
    })();
    await runSetup(t.steps);
    expect(t.said.join("\n")).toContain("point your Cloudflare Tunnel hostname at http://127.0.0.1:9222");
  });
});
