import { spawn } from "node:child_process";

/** Minimal OS secret store: holds one base64 master key per account name. */
export interface Keychain {
  readonly name: string;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a command, feeding `input` on stdin. Secrets only ever travel on stdin/stdout, never argv. */
export type ExecFn = (command: string, args: string[], input?: string) => Promise<ExecResult>;

const KEYCHAIN_SERVICE = "penny-cua";

const defaultExec: ExecFn = (command, args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });

const ACCOUNT_RE = /^[A-Za-z0-9._-]+$/;

function checkAccount(account: string): string {
  if (!ACCOUNT_RE.test(account)) throw new Error("invalid keychain account name");
  return account;
}

/**
 * macOS login keychain through `security`. The secret is sent as a command on the stdin of
 * `security -i` so it never appears in argv. Not exercised on real macOS in CI: covered by a
 * fake-exec test only.
 */
export function macKeychain(exec: ExecFn = defaultExec): Keychain {
  const lookup = async (account: string): Promise<string | undefined> => {
    const res = await exec("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", checkAccount(account), "-w"]);
    return res.code === 0 ? res.stdout.replace(/\r?\n$/, "") : undefined;
  };
  return {
    name: "macOS Keychain",
    get: lookup,
    async set(account, secret) {
      if (!/^[A-Za-z0-9+/=_-]+$/.test(secret)) throw new Error("keychain secrets must be base64");
      await exec("security", ["-i"], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${checkAccount(account)} -w ${secret}\n`);
      if ((await lookup(account)) !== secret) throw new Error("macOS Keychain did not store the key");
    },
    async delete(account) {
      await exec("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", checkAccount(account)]);
    },
  };
}

/** Linux Secret Service (GNOME Keyring, KWallet) through `secret-tool`, secret on stdin. */
export function linuxKeychain(exec: ExecFn = defaultExec): Keychain {
  return {
    name: "Secret Service (secret-tool)",
    async get(account) {
      const res = await exec("secret-tool", ["lookup", "service", KEYCHAIN_SERVICE, "account", checkAccount(account)]);
      return res.code === 0 && res.stdout ? res.stdout.replace(/\r?\n$/, "") : undefined;
    },
    async set(account, secret) {
      const res = await exec(
        "secret-tool",
        ["store", "--label", "penny-cua vault key", "service", KEYCHAIN_SERVICE, "account", checkAccount(account)],
        secret,
      );
      if (res.code !== 0) throw new Error(`secret-tool store failed: ${res.stderr.trim() || res.code}`);
    },
    async delete(account) {
      await exec("secret-tool", ["clear", "service", KEYCHAIN_SERVICE, "account", checkAccount(account)]);
    },
  };
}

/**
 * Returns the OS keychain when it is usable, otherwise undefined (Windows, headless Linux without
 * a Secret Service session, missing `secret-tool`).
 */
export async function detectKeychain(opts: { platform?: NodeJS.Platform; exec?: ExecFn } = {}): Promise<Keychain | undefined> {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  try {
    if (platform === "darwin") {
      const res = await exec("security", ["help"]);
      return res.code === null ? undefined : macKeychain(exec);
    }
    if (platform === "linux") {
      const res = await exec("secret-tool", ["lookup", "service", KEYCHAIN_SERVICE, "account", "__probe__"]);
      const usable = res.code === 0 || (res.code === 1 && res.stderr.trim() === "");
      return usable ? linuxKeychain(exec) : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
