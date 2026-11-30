import { existsSync, readFileSync } from "node:fs";
import { InvalidArgumentError, type Command } from "commander";
import type { Paths } from "../../config/paths.js";
import type { Config } from "../../config/schema.js";
import { SECRET_FIELDS, type SecretKind, type SecretPreview, type Vault } from "../../types.js";
import { PennyError, errorMessage } from "../../util/errors.js";
import { writeFileAtomic } from "../../util/fs.js";
import {
  PromptAbortedError,
  confirm,
  generatePassphrase,
  generatePassword,
  openVaultForCli,
  promptHidden,
  promptLine,
  type NewProtection,
  type PromptIO,
  type VaultAdmin,
} from "../../vault/index.js";

/** Streams and terminal facts used by the commands; overridden in tests. */
export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  prompt: PromptIO;
  /** stdin and stdout are both terminals (required to reveal a secret). */
  interactive: boolean;
  setExitCode(code: number): void;
  env: NodeJS.ProcessEnv;
}

export interface VaultCommandContext {
  config: Config;
  paths: Paths;
  getVault: () => Promise<Vault>;
  io?: CliIO;
}

const VISIBLE_PROMPT_FIELDS = new Set(["username", "url", "issuer", "account", "service"]);

function defaultIO(): CliIO {
  return {
    stdout: (t) => void process.stdout.write(t),
    stderr: (t) => void process.stderr.write(t),
    prompt: { input: process.stdin, output: process.stderr },
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    setExitCode: (c) => void (process.exitCode = c),
    env: process.env,
  };
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];

function parseInteger(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError("must be a positive integer");
  return n;
}

function isAdmin(vault: Vault): vault is VaultAdmin {
  return "changeProtection" in vault && "info" in vault && "init" in vault;
}

function isKind(kind: string): kind is SecretKind {
  return Object.prototype.hasOwnProperty.call(SECRET_FIELDS, kind);
}

async function readAll(stream: PromptIO["input"]): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += chunk.toString();
  return text;
}

/** Accepts a JSON object or one name=value per line. */
function parseFieldInput(text: string): Record<string, string> {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("stdin JSON must be an object of field values");
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
  }
  const fields: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error("stdin must be a JSON object or name=value lines");
    fields[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }
  return fields;
}

function describe(p: SecretPreview): string {
  const hints = Object.entries(p.hints)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return [p.id.padEnd(16), p.kind.padEnd(8), p.label.slice(0, 28).padEnd(28), (p.site ?? "-").padEnd(24), p.fields.join(","), hints, p.kind === "card" ? "[refused: cards go through Link]" : ""].join("  ").trimEnd();
}

const CARD_NOTICE = (count: number): string =>
  `${count} saved card record${count === 1 ? " is" : "s are"} no longer usable: penny-cua does not store cards, payments go through Link (penny-cua payments setup). Delete ${count === 1 ? "it" : "them"} with: penny-cua vault remove-cards\n`;

/** Registers the `vault` command group. */
export function register(program: Command, ctx: VaultCommandContext): void {
  const io = ctx.io ?? defaultIO();
  const vault = program.command("vault").description("Manage the encrypted secret vault");

  const admin = async (): Promise<VaultAdmin> => {
    const v = await ctx.getVault();
    return isAdmin(v) ? v : openVaultForCli({ paths: ctx.paths, warn: (m) => io.stderr(`${m}\n`) });
  };

  const action =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      try {
        await fn(...args);
      } catch (err) {
        io.stderr(`error: ${err instanceof PromptAbortedError ? "input cancelled" : errorMessage(err)}\n`);
        io.setExitCode(err instanceof PennyError && err.status === 401 ? 2 : 1);
      }
    };

  const newPassphrase = async (label: string): Promise<string> => {
    const first = await promptHidden(`${label}: `, io.prompt);
    if (first.length < 8) throw new Error("Passphrase must be at least 8 characters");
    const again = await promptHidden("Repeat passphrase: ", io.prompt);
    if (first !== again) throw new Error("Passphrases do not match");
    return first;
  };

  const kdfOptions = (o: { kdfPasses?: number; kdfMemMib?: number }) => ({
    ...(o.kdfPasses === undefined ? {} : { opslimit: o.kdfPasses }),
    ...(o.kdfMemMib === undefined ? {} : { memlimit: o.kdfMemMib * 1024 * 1024 }),
  });

  vault
    .command("init")
    .description("Create the vault (OS keychain when available, else passphrase, else key file)")
    .option("--method <method>", "auto | keychain | passphrase | keyfile", "auto")
    .option("--kdf-passes <n>", "Argon2id passes (default 3)", parseInteger)
    .option("--kdf-mem-mib <n>", "Argon2id memory in MiB (default 64)", parseInteger)
    .action(
      action(async (o: { method: string; kdfPasses?: number; kdfMemMib?: number }) => {
        const v = await admin();
        const info = await v.info();
        if (info.initialized) throw new Error(`A vault already exists at ${ctx.paths.vaultFile}`);
        const envPassphrase = io.env["PENNY_CUA_VAULT_PASSPHRASE"];
        const preferPrompt = Boolean(envPassphrase) || (!info.keychain && io.interactive);
        const method = o.method !== "auto" ? o.method : preferPrompt ? "passphrase" : info.keychain ? "keychain" : "keyfile";
        let protection: NewProtection;
        if (method === "passphrase") {
          const chosen = envPassphrase || (await newPassphrase("New vault passphrase"));
          protection = { type: "passphrase", passphrase: chosen, kdf: kdfOptions(o) };
        } else if (method === "keychain" || method === "keyfile") {
          protection = { type: method };
        } else {
          throw new Error("--method must be auto, keychain, passphrase or keyfile");
        }
        await v.init(protection);
        io.stdout(`Vault created at ${ctx.paths.vaultFile} (protection: ${method}).\n`);
        if (method === "keyfile") io.stderr("WARNING: the key file sits next to the vault; prefer 'vault passwd --method passphrase'.\n");
        if (method === "passphrase") io.stderr("Headless servers: set PENNY_CUA_VAULT_PASSPHRASE or PENNY_CUA_VAULT_PASSPHRASE_FILE for the daemon.\n");
      }),
    );

  vault
    .command("status")
    .description("Show vault location and protection without unlocking")
    .action(
      action(async () => {
        const info = await (await admin()).info();
        io.stdout(`file: ${ctx.paths.vaultFile}\ninitialized: ${info.initialized}\n`);
        if (info.initialized) io.stdout(`protection: ${info.protection}\nsecrets: ${info.records}\nupdated: ${info.updatedAt}\n`);
        io.stdout(`keychain: ${info.keychain ?? "not available"}\n`);
      }),
    );

  vault
    .command("add <kind>")
    .description(`Add a secret. kinds: ${Object.keys(SECRET_FIELDS).join(", ")}. Values are read from a hidden prompt or --stdin`)
    .requiredOption("--label <label>", "Human-readable name")
    .option("--site <host>", "Hostname the secret belongs to (github.com)")
    .option("--tag <tag>", "Tag (repeatable)", collect, [] as string[])
    .option("--field <name>", "Field name to prompt for (kind generic; repeatable)", collect, [] as string[])
    .option("--stdin", "Read a JSON object or name=value lines from stdin")
    .option("--set <name=value>", "Field value on the command line (needs --insecure-argv)", collect, [] as string[])
    .option("--insecure-argv", "Allow --set; values are visible in ps and shell history")
    .action(
      action(async (kind: string, o: { label: string; site?: string; tag: string[]; field: string[]; stdin?: boolean; set: string[]; insecureArgv?: boolean }) => {
        if (kind === "card") throw new PennyError("penny-cua does not store card numbers. Payments go through Link: run penny-cua payments setup.", "cards_not_stored", 400);
        if (!isKind(kind)) throw new Error(`Unknown kind "${kind}". Use one of: ${Object.keys(SECRET_FIELDS).join(", ")}`);
        if (o.set.length > 0 && !o.insecureArgv) {
          throw new Error("Refusing secrets on the command line (visible in ps and shell history). Use the prompt or --stdin, or pass --insecure-argv.");
        }
        const v = await admin();
        let fields: Record<string, string> = {};
        if (o.stdin) {
          await v.info();
          fields = parseFieldInput(await readAll(io.prompt.input));
        } else if (o.set.length > 0) {
          for (const pair of o.set) {
            const eq = pair.indexOf("=");
            if (eq <= 0) throw new Error("--set expects name=value");
            fields[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        } else {
          const names = kind === "generic" ? o.field : SECRET_FIELDS[kind];
          if (names.length === 0) throw new Error("Kind generic needs at least one --field <name>");
          for (const name of names) {
            const label = `${name}${VISIBLE_PROMPT_FIELDS.has(name) ? "" : " (hidden)"} [Enter to skip]: `;
            const value = VISIBLE_PROMPT_FIELDS.has(name) ? await promptLine(label, io.prompt) : await promptHidden(label, io.prompt);
            if (value) fields[name] = value;
          }
        }
        const preview = await v.add({ kind, label: o.label, ...(o.site ? { site: o.site } : {}), fields, tags: o.tag });
        io.stdout(`Saved ${preview.id} (${preview.label})\n`);
      }),
    );

  vault
    .command("list")
    .alias("ls")
    .description("List secrets (masked previews only)")
    .option("--site <host>", "Only secrets that apply to this host")
    .option("--kind <kind>", "Only this kind")
    .option("--query <text>", "Match label, site or tag")
    .option("--json", "Machine-readable output")
    .action(
      action(async (o: { site?: string; kind?: string; query?: string; json?: boolean }) => {
        if (o.kind && !isKind(o.kind)) throw new Error(`Unknown kind "${o.kind}"`);
        const items = await (await admin()).list({ ...(o.site ? { site: o.site } : {}), ...(o.kind ? { kind: o.kind as SecretKind } : {}), ...(o.query ? { query: o.query } : {}) });
        if (o.json) return io.stdout(JSON.stringify(items, null, 2) + "\n");
        if (items.length === 0) return io.stdout("No secrets.\n");
        io.stdout(items.map(describe).join("\n") + "\n");
        const cards = items.filter((p) => p.kind === "card").length;
        if (cards > 0) io.stderr(CARD_NOTICE(cards));
      }),
    );

  vault
    .command("remove-cards")
    .description("Delete the card records an older version saved (penny-cua no longer stores cards)")
    .option("--yes", "Do not ask for confirmation")
    .action(
      action(async (o: { yes?: boolean }) => {
        const v = await admin();
        const cards = (await v.list()).filter((p) => p.kind === "card");
        if (cards.length === 0) return io.stdout("No saved cards.\n");
        io.stdout(cards.map(describe).join("\n") + "\n");
        if (!o.yes && !(await confirm(`Delete ${cards.length} saved card record${cards.length === 1 ? "" : "s"}?`, io.prompt))) return;
        for (const card of cards) await v.remove(card.id);
        io.stdout(`Removed ${cards.length} card record${cards.length === 1 ? "" : "s"}.\n`);
      }),
    );

  vault
    .command("show <id>")
    .description("Show a secret's preview. --reveal prints one field after a terminal confirmation (audited)")
    .option("--reveal <field>", "Print this field's plaintext (interactive terminal only)")
    .option("--json", "Machine-readable preview")
    .action(
      action(async (id: string, o: { reveal?: string; json?: boolean }) => {
        const v = await admin();
        const preview = await v.preview(id);
        if (!preview) throw new Error(`Secret ${id} not found`);
        if (o.reveal) {
          if (!io.interactive) throw new Error("--reveal needs an interactive terminal (stdin and stdout must be TTYs)");
          if (!preview.fields.includes(o.reveal)) throw new Error(`Secret has no field "${o.reveal}". Fields: ${preview.fields.join(", ")}`);
          const ok = await confirm(`Print ${o.reveal} of "${preview.label}" to this terminal?`, io.prompt);
          const stamp = new Date().toISOString();
          io.stderr(`[vault-audit] ${stamp} reveal ${ok ? "granted" : "denied"} secret=${id} field=${o.reveal}\n`);
          if (!ok) return;
          return io.stdout((await v.getField(id, o.reveal)) + "\n");
        }
        if (o.json) return io.stdout(JSON.stringify(preview, null, 2) + "\n");
        io.stdout(
          [
            `id:      ${preview.id}`,
            `kind:    ${preview.kind}`,
            `label:   ${preview.label}`,
            `site:    ${preview.site ?? "-"}`,
            `fields:  ${preview.fields.join(", ")}`,
            ...Object.entries(preview.hints).map(([k, h]) => `hint:    ${k} = ${h}`),
            `tags:    ${preview.tags.join(", ") || "-"}`,
            `updated: ${preview.updatedAt}`,
          ].join("\n") + "\n",
        );
      }),
    );

  vault
    .command("remove <id>")
    .alias("rm")
    .description("Delete a secret")
    .option("--yes", "Do not ask for confirmation")
    .action(
      action(async (id: string, o: { yes?: boolean }) => {
        const v = await admin();
        const preview = await v.preview(id);
        if (!preview) throw new Error(`Secret ${id} not found`);
        if (!o.yes && !(await confirm(`Delete "${preview.label}" (${id})?`, io.prompt))) return;
        await v.remove(id);
        io.stdout(`Removed ${id}\n`);
      }),
    );

  vault
    .command("generate")
    .description("Print random password(s); nothing is stored")
    .option("--length <n>", "Password length (default 24)", parseInteger)
    .option("--no-symbols", "Letters and digits only")
    .option("--avoid-ambiguous", "Skip look-alike characters (O 0 l 1 I)")
    .option("--passphrase", "Diceware-style passphrase instead of random characters")
    .option("--words <n>", "Words in a passphrase (default 6)", parseInteger)
    .option("--count <n>", "How many to print", parseInteger, 1)
    .action(
      action(async (o: { length?: number; symbols: boolean; avoidAmbiguous?: boolean; passphrase?: boolean; words?: number; count: number }) => {
        for (let i = 0; i < o.count; i++) {
          io.stdout(
            (o.passphrase
              ? generatePassphrase({ ...(o.words === undefined ? {} : { words: o.words }) })
              : generatePassword({ ...(o.length === undefined ? {} : { length: o.length }), symbols: o.symbols, ...(o.avoidAmbiguous ? { avoidAmbiguous: true } : {}) })) + "\n",
          );
        }
      }),
    );

  vault
    .command("totp <id>")
    .description("Print the current one-time code for a login or totp secret")
    .option("--field <name>", "Field holding the seed (default totp / seed)")
    .action(
      action(async (id: string, o: { field?: string }) => {
        const { code, expiresInSec } = await (await admin()).totp(id, o.field);
        io.stdout(`${code}  (valid for ${expiresInSec}s)\n`);
      }),
    );

  vault
    .command("passwd")
    .description("Change the vault passphrase, or switch protection method (records are not re-encrypted)")
    .option("--method <method>", "passphrase | keychain | keyfile", "passphrase")
    .option("--kdf-passes <n>", "Argon2id passes", parseInteger)
    .option("--kdf-mem-mib <n>", "Argon2id memory in MiB", parseInteger)
    .action(
      action(async (o: { method: string; kdfPasses?: number; kdfMemMib?: number }) => {
        const v = await admin();
        const info = await v.info();
        if (!info.initialized) throw new Error("No vault yet. Run: penny-cua vault init");
        if (o.method === "passphrase" && info.protection !== "passphrase") io.stderr(`Switching from ${info.protection} protection to a passphrase.\n`);
        await v.unlock();
        if (o.method === "passphrase") {
          await v.changeProtection({ type: "passphrase", passphrase: await newPassphrase("New passphrase"), kdf: kdfOptions(o) });
        } else if (o.method === "keychain" || o.method === "keyfile") {
          await v.changeProtection({ type: o.method });
        } else {
          throw new Error("--method must be passphrase, keychain or keyfile");
        }
        io.stdout(`Vault protection is now: ${o.method}\n`);
        if (o.method === "passphrase") io.stderr("Update PENNY_CUA_VAULT_PASSPHRASE / _FILE for any daemon that unlocks this vault.\n");
      }),
    );

  vault
    .command("export <file>")
    .description("Write an encrypted export (own passphrase) for backup or moving machines")
    .option("--force", "Overwrite an existing file")
    .action(
      action(async (file: string, o: { force?: boolean }) => {
        if (existsSync(file) && !o.force) throw new Error(`${file} already exists (use --force)`);
        const v = await admin();
        await v.unlock();
        const text = await v.exportEncrypted(await newPassphrase("Export passphrase"));
        writeFileAtomic(file, text, 0o600);
        io.stdout(`Encrypted export written to ${file}\n`);
      }),
    );

  vault
    .command("import <file>")
    .description("Import an encrypted export. Existing ids are kept unless --overwrite")
    .option("--overwrite", "Replace secrets whose ids already exist")
    .action(
      action(async (file: string, o: { overwrite?: boolean }) => {
        const text = readFileSync(file, "utf8");
        const v = await admin();
        await v.unlock();
        const result = await v.importEncrypted(text, await promptHidden("Export passphrase: ", io.prompt), { overwrite: Boolean(o.overwrite) });
        io.stdout(`Imported: ${result.added} added, ${result.replaced} replaced, ${result.skipped} skipped\n`);
        if (result.cards > 0) io.stderr(`${result.cards} card record${result.cards === 1 ? " was" : "s were"} not imported: penny-cua does not store cards, payments go through Link (penny-cua payments setup).\n`);
      }),
    );

  vault
    .command("lock")
    .description("Lock the vault held by this process")
    .action(
      action(async () => {
        (await ctx.getVault()).lock();
        io.stdout("Locked for this process. A running daemon keeps its own unlocked copy until it stops; restart it to lock it.\n");
      }),
    );
}
