import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema } from "../../config/schema.js";
import { paths } from "../../config/paths.js";
import { createVault } from "../../vault/index.js";
import { plantLegacyCard } from "../../../tests/helpers/legacy-card.js";
import { memoryKeychain } from "../../../tests/helpers/memory-keychain.js";
import { register, type CliIO } from "./vault.js";

const PASS = "correct horse battery";
let home: string;
let out: string;
let err: string;
let exit: number | undefined;

interface Harness {
  run(args: string[], opts?: { stdin?: string; interactive?: boolean; env?: NodeJS.ProcessEnv }): Promise<void>;
}

function harness(): Harness {
  const p = paths(home);
  return {
    async run(args, opts = {}) {
      out = "";
      err = "";
      exit = undefined;
      const stdin = new PassThrough();
      stdin.end(opts.stdin ?? "");
      const env = opts.env ?? { PENNY_CUA_VAULT_PASSPHRASE: PASS };
      const io: CliIO = {
        stdout: (t) => void (out += t),
        stderr: (t) => void (err += t),
        prompt: { input: stdin, output: new PassThrough() },
        interactive: opts.interactive ?? false,
        setExitCode: (c) => void (exit = c),
        env,
      };
      const vault = createVault({
        file: p.vaultFile,
        kdf: { opslimit: 1, memlimit: 8 * 1024 * 1024 },
        env,
        keychain: memoryKeychain(),
        warn: (m) => void (err += m + "\n"),
        promptPassphrase: async () => PASS,
      });
      const program = new Command().exitOverride();
      register(program, { config: configSchema.parse({}), paths: p, getVault: async () => vault, io });
      await program.parseAsync(["node", "penny", "vault", ...args]);
    },
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "penny-cli-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("vault CLI", () => {
  it("init -> add via stdin -> list shows masked previews only", async () => {
    const h = harness();
    await h.run(["init", "--method", "passphrase", "--kdf-mem-mib", "8", "--kdf-passes", "1"]);
    expect(out).toMatch(/Vault created/);
    expect(statSync(paths(home).vaultFile).mode & 0o777).toBe(0o600);

    await h.run(["add", "login", "--label", "GitHub", "--site", "github.com", "--stdin"], { stdin: JSON.stringify({ username: "alice@example.com", password: "hunter2-hunter2" }) });
    expect(out).toMatch(/Saved sec_/);

    await h.run(["list"]);
    expect(out).toContain("GitHub");
    expect(out).toContain("github.com");
    expect(out).toContain("username=a***@example.com");
    expect(out).not.toContain("hunter2");

    await h.run(["list", "--site", "gist.github.com", "--json"]);
    expect(JSON.parse(out)).toHaveLength(1);
    await h.run(["list", "--site", "example.org"]);
    expect(out).toBe("No secrets.\n");
  });

  it("accepts name=value lines on stdin and hidden prompts from piped input", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "api_key", "--label", "Stripe", "--stdin"], { stdin: "key=sk_live_abcdef\nservice=stripe\n" });
    expect(out).toMatch(/Saved/);
    await h.run(["add", "login", "--label", "Prompted"], { stdin: "bob\nbob-password-1\n\n\n" });
    expect(out).toMatch(/Saved/);
    await h.run(["show", "--json", (await listIds())[0]!]);
    expect(out).not.toContain("sk_live");
  });

  async function listIds(env?: NodeJS.ProcessEnv): Promise<string[]> {
    await harness().run(["list", "--json"], env ? { env } : {});
    return (JSON.parse(out) as { id: string }[]).map((p) => p.id);
  }

  it("refuses secrets on argv unless --insecure-argv", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "note", "--label", "n", "--set", "text=top-secret-text"]);
    expect(exit).toBe(1);
    expect(err).toMatch(/--insecure-argv/);
    await h.run(["add", "note", "--label", "n", "--set", "text=top-secret-text", "--insecure-argv"]);
    expect(exit).toBeUndefined();
    expect(out).toMatch(/Saved/);
  });

  it("rejects unknown kinds and malformed input with a non-zero exit code", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "bogus", "--label", "x", "--stdin"], { stdin: "a=b" });
    expect(exit).toBe(1);
    expect(err).toMatch(/Unknown kind/);
    await h.run(["add", "login", "--label", "x", "--stdin"], { stdin: "not valid" });
    expect(exit).toBe(1);
  });

  it("show without --reveal prints no secrets; --reveal needs a TTY, confirmation and is audited", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "login", "--label", "Site", "--stdin"], { stdin: "username=zed\npassword=plain-text-pass-1" });
    const id = (await listIds())[0]!;

    await h.run(["show", id]);
    expect(out).toContain("fields:  username, password");
    expect(out).not.toContain("plain-text-pass-1");

    await h.run(["show", id, "--reveal", "password"]);
    expect(exit).toBe(1);
    expect(err).toMatch(/interactive terminal/);
    expect(out).toBe("");

    await h.run(["show", id, "--reveal", "password"], { interactive: true, stdin: "n\n" });
    expect(out).toBe("");
    expect(err).toMatch(/\[vault-audit\].*reveal denied.*field=password/);

    await h.run(["show", id, "--reveal", "password"], { interactive: true, stdin: "y\n" });
    expect(out).toBe("plain-text-pass-1\n");
    expect(err).toMatch(/\[vault-audit\].*reveal granted/);
    expect(err).not.toContain("plain-text-pass-1");

    await h.run(["show", id, "--reveal", "cvc"], { interactive: true, stdin: "y\n" });
    expect(err).toMatch(/no field "cvc"/);
  });

  it("remove asks for confirmation unless --yes", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "note", "--label", "n", "--stdin"], { stdin: "text=something-secret" });
    const id = (await listIds())[0]!;
    await h.run(["rm", id], { stdin: "n\n" });
    expect(await listIds()).toHaveLength(1);
    await h.run(["rm", id], { stdin: "y\n" });
    expect(await listIds()).toHaveLength(0);
    await h.run(["rm", id, "--yes"]);
    expect(exit).toBe(1);
  });

  it("generate prints passwords and passphrases without touching the vault", async () => {
    await harness().run(["generate", "--length", "16", "--no-symbols", "--count", "3"]);
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l).toMatch(/^[A-Za-z0-9]{16}$/);
    await harness().run(["generate", "--passphrase", "--words", "4"]);
    expect(out.trim().split("-")).toHaveLength(5);
    await expect(harness().run(["generate", "--length", "abc"])).rejects.toThrow(/positive integer/);
  });

  it("totp prints the code and remaining seconds", async () => {
    const h = harness();
    await h.run(["init", "--method", "keyfile"]);
    await h.run(["add", "totp", "--label", "T", "--stdin"], { stdin: "seed=JBSWY3DPEHPK3PXP" });
    await h.run(["totp", (await listIds())[0]!]);
    expect(out).toMatch(/^\d{6} {2}\(valid for \d+s\)\n$/);
  });

  it("passwd rotates the passphrase and export/import round-trips", async () => {
    const h = harness();
    await h.run(["init", "--method", "passphrase", "--kdf-mem-mib", "8", "--kdf-passes", "1"], { env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    await h.run(["add", "note", "--label", "n", "--stdin"], { stdin: "text=keep-me-safe-1" });

    await h.run(["passwd", "--kdf-mem-mib", "8", "--kdf-passes", "1"], { stdin: "second passphrase\nsecond passphrase\n" });
    expect(out).toMatch(/now: passphrase/);
    const newEnv = { PENNY_CUA_VAULT_PASSPHRASE: "second passphrase" };
    await h.run(["list"], { env: newEnv });
    expect(out).toContain("n ");

    await h.run(["passwd"], { stdin: "abc\nabc\n", env: newEnv });
    expect(exit).toBe(1);
    expect(err).toMatch(/at least 8/);
    await h.run(["passwd"], { stdin: "different one\nmismatch two\n", env: newEnv });
    expect(err).toMatch(/do not match/);

    const exportFile = join(home, "backup.json");
    await h.run(["export", exportFile], { stdin: "export pass 1\nexport pass 1\n", env: newEnv });
    expect(statSync(exportFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(exportFile, "utf8")).not.toContain("keep-me-safe-1");
    await h.run(["export", exportFile], { stdin: "x\nx\n", env: newEnv });
    expect(err).toMatch(/already exists/);

    await h.run(["rm", "--yes", ...(await listIds(newEnv))], { env: newEnv });
    await h.run(["import", exportFile], { stdin: "wrong pass\n", env: newEnv });
    expect(exit).toBe(2);
    await h.run(["import", exportFile], { stdin: "export pass 1\n", env: newEnv });
    expect(out).toMatch(/1 added/);
  });

  describe("cards", () => {
    const plant = async (): Promise<string> => {
      const vault = createVault({ file: paths(home).vaultFile, kdf: { opslimit: 1, memlimit: 8 * 1024 * 1024 }, env: { PENNY_CUA_VAULT_PASSPHRASE: PASS }, keychain: memoryKeychain(), warn: () => {} });
      return plantLegacyCard(vault, { number: "4242424242424242", cvc: "123" });
    };

    it("add refuses a card and points to Link", async () => {
      const h = harness();
      await h.run(["init", "--method", "keyfile"]);
      await h.run(["add", "card", "--label", "Visa", "--stdin"], { stdin: "number=4242424242424242" });
      expect(exit).toBe(1);
      expect(err).toMatch(/does not store card numbers/);
      expect(err).toMatch(/penny-cua payments setup/);
      await h.run(["list"]);
      expect(out).toBe("No secrets.\n");
    });

    it("list marks an old card record, prints the notice on stderr and keeps stdout clean", async () => {
      const h = harness();
      await h.run(["init", "--method", "keyfile"]);
      await plant();
      await h.run(["list"]);
      expect(out).toContain("[refused: cards go through Link]");
      expect(out).not.toContain("4242424242424242");
      expect(err).toMatch(/1 saved card record is no longer usable.*penny-cua vault remove-cards/);
    });

    it("remove-cards deletes only cards, after confirmation", async () => {
      const h = harness();
      await h.run(["init", "--method", "keyfile"]);
      await h.run(["add", "note", "--label", "keep", "--stdin"], { stdin: "text=hello" });
      await plant();
      await h.run(["remove-cards"], { stdin: "n\n" });
      expect((await listIds()).length).toBe(2);
      await h.run(["remove-cards", "--yes"]);
      expect(out).toMatch(/Removed 1 card record\./);
      await h.run(["list", "--json"]);
      expect((JSON.parse(out) as { kind: string }[]).map((p) => p.kind)).toEqual(["note"]);
      await h.run(["remove-cards", "--yes"]);
      expect(out).toBe("No saved cards.\n");
    });

    it("import skips cards and says how many", async () => {
      const h = harness();
      await h.run(["init", "--method", "keyfile"]);
      await h.run(["add", "note", "--label", "n", "--stdin"], { stdin: "text=hello" });
      await plant();
      const file = join(home, "backup.json");
      await h.run(["export", file], { stdin: "export pass 1\nexport pass 1\n" });
      for (const id of await listIds()) await h.run(["rm", "--yes", id]);
      await h.run(["import", file], { stdin: "export pass 1\n" });
      expect(out).toMatch(/1 added/);
      expect(err).toMatch(/1 card record was not imported.*Link/);
    });
  });

  it("status reports protection, and lock explains its scope", async () => {
    const h = harness();
    await h.run(["status"]);
    expect(out).toMatch(/initialized: false/);
    await h.run(["init", "--method", "keychain"]);
    await h.run(["status"]);
    expect(out).toMatch(/protection: keychain/);
    await h.run(["lock"]);
    expect(out).toMatch(/Locked for this process/);
  });

  it("reports a missing vault clearly", async () => {
    await harness().run(["list"]);
    expect(exit).toBe(1);
    expect(err).toMatch(/vault init/);
  });
});
