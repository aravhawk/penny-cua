import { existsSync } from "node:fs";
import type { Config } from "../config/schema.js";
import { paths, pennyHome } from "../config/paths.js";
import { LinkCli } from "./link-cli.js";

/** The link-cli wrapper for this config: payments.linkCli, else penny-cua's own install, else link-cli on PATH. */
export function createLinkCli(config: Config, overrides: { env?: NodeJS.ProcessEnv } = {}): LinkCli {
  const p = paths(pennyHome(config.home));
  return new LinkCli({
    binary: config.payments.linkCli ?? (existsSync(p.linkBinary) ? p.linkBinary : "link-cli"),
    authFile: p.linkAuthFile,
    test: config.payments.test,
    ...(overrides.env ? { env: overrides.env } : {}),
  });
}
