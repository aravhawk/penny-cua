import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PennyError } from "../util/errors.js";
import { runExec } from "../util/exec.js";

export const LINK_CLI_PACKAGE = "@stripe/link-cli";
/** The release penny-cua's wrapper was written against. A newer one is used only when the person installs it themselves. */
export const LINK_CLI_VERSION = "1.6.0";

/** Installs link-cli from npm into penny-cua's own directory: no root, no global install, nothing vendored. */
export async function installLinkCli(dir: string, run: typeof runExec = runExec): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) writeFileSync(manifest, '{"private":true}\n');
  const res = await run("npm", ["install", "--no-audit", "--no-fund", "--save-exact", "--prefix", dir, `${LINK_CLI_PACKAGE}@${LINK_CLI_VERSION}`], { timeoutMs: 300_000 });
  if (res.code === 0) return;
  const reason = res.stderr.trim().split("\n").find((l) => l.trim()) ?? "no output";
  throw new PennyError(`could not install ${LINK_CLI_PACKAGE}: ${reason}`, "link_install_failed", 500, `Install it yourself with: npm install -g ${LINK_CLI_PACKAGE}, then run penny-cua payments setup`);
}
