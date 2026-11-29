import { homedir } from "node:os";
import { join } from "node:path";

/** Root of all penny-cua state: config, vault, tasks, profiles, auth, logs. */
export function pennyHome(override?: string): string {
  return override ?? process.env["PENNY_CUA_HOME"] ?? join(homedir(), ".penny-cua");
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
  } as const;
}
export type Paths = ReturnType<typeof paths>;
