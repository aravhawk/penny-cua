import { homedir } from "node:os";
import { join } from "node:path";

/** Root of all penny-cua state: config, vault, tasks, profiles, auth, logs. */
export function pennyHome(override?: string): string {
  // An empty PENNY_CUA_HOME means unset; used as-is it would put the state (and config) in the current directory.
  const home = process.env["PENNY_CUA_HOME"];
  return override ?? (home?.trim() ? home : join(homedir(), ".penny-cua"));
}

export function paths(home: string) {
  return {
    home,
    config: join(home, "config.json"),
    vaultDir: join(home, "vault"),
    vaultFile: join(home, "vault", "vault.json"),
    tasksDir: join(home, "tasks"),
    profilesDir: join(home, "profiles"),
    authDir: join(home, "auth"),
    tokensFile: join(home, "auth", "tokens.json"),
    auditLog: join(home, "auth", "audit.log"),
    logsDir: join(home, "logs"),
    runDir: join(home, "run"),
    skillsDir: join(home, "skills"),
    paymentsDir: join(home, "payments"),
    linkAuthFile: join(home, "payments", "link-auth.json"),
    linkInstallDir: join(home, "payments", "link"),
    linkBinary: join(home, "payments", "link", "node_modules", ".bin", "link-cli"),
  } as const;
}
export type Paths = ReturnType<typeof paths>;
