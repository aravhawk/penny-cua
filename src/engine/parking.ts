import { errorMessage } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import type { BrowserEnvironment } from "./deps.js";

interface Parked {
  taskId: string;
  session: string;
  env: BrowserEnvironment;
  timer: NodeJS.Timeout | undefined;
}

/**
 * Keeps a finished task's browser open for a while, so a task that continues it (`resumeFrom`) finds the same
 * tab, URL and page state instead of a fresh about:blank. At most one browser is parked per profile: a
 * Chromium profile can only be open in one browser at a time, so a new task on the same profile either takes
 * the parked browser over (it continues that task) or closes it first.
 */
export class BrowserParking {
  private readonly parked = new Map<string, Parked>();
  /** Sessions a running task holds; a second continuation of the same task must not share its browser. */
  private readonly active = new Set<string>();

  constructor(
    private readonly ttlMs: number,
    private readonly logger: Logger,
  ) {}

  /** Park `env` under `profile` instead of closing it. Closes it right away when parking is off or the environment cannot be handed over. */
  async park(profile: string, entry: { taskId: string; session: string; env: BrowserEnvironment }): Promise<void> {
    await this.release(profile);
    if (this.ttlMs <= 0 || !entry.env.detach) {
      await this.close(entry.env);
      return;
    }
    const timer = setTimeout(() => {
      if (this.parked.get(profile)?.env !== entry.env) return;
      this.parked.delete(profile);
      void this.close(entry.env);
    }, Math.min(this.ttlMs, 2_147_000_000));
    timer.unref();
    this.parked.set(profile, { ...entry, timer });
  }

  /**
   * Make `profile` free for a new task that will use browser session `session`. A parked browser with that
   * session is handed over (left running and forgotten here), so the new task's environment attaches to it;
   * any other parked browser on the profile is closed. Returns true when a parked browser on `profile` was
   * handed over (one parked under another profile is relaunched by agent-browser, so its page does not survive).
   */
  async claim(profile: string, session: string): Promise<boolean> {
    this.active.add(session);
    let adopted = false;
    for (const [key, entry] of [...this.parked]) {
      const same = entry.session === session;
      if (!same && key !== profile) continue;
      this.parked.delete(key);
      clearTimeout(entry.timer);
      if (same && entry.env.detach) {
        await entry.env.detach().catch((err: unknown) => this.logger.debug("parked browser detach failed", { error: errorMessage(err) }));
        adopted ||= key === profile;
      } else {
        await this.close(entry.env);
      }
    }
    return adopted;
  }

  /** Whether a running task holds browser session `session`. */
  inUse(session: string): boolean {
    return this.active.has(session);
  }

  /** A run that claimed `session` has ended (its browser is parked or closed next). */
  done(session: string): void {
    this.active.delete(session);
  }

  /** The task whose browser is parked on `profile`, if any. */
  parkedTask(profile: string): string | undefined {
    return this.parked.get(profile)?.taskId;
  }

  /** Close every parked browser (daemon shutdown). */
  async closeAll(): Promise<void> {
    const all = [...this.parked.keys()];
    await Promise.all(all.map((profile) => this.release(profile)));
  }

  private async release(profile: string): Promise<void> {
    const entry = this.parked.get(profile);
    if (!entry) return;
    this.parked.delete(profile);
    clearTimeout(entry.timer);
    await this.close(entry.env);
  }

  private async close(env: BrowserEnvironment): Promise<void> {
    await env.cleanup().catch((err: unknown) => this.logger.warn("browser cleanup failed", { error: errorMessage(err) }));
  }
}
