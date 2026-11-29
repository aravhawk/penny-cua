import type { Config, SecretRef } from "../../config/schema.js";
import type { Notifier, Redactor } from "../../types.js";
import type { Logger } from "../../util/logger.js";
import { DiscordNotifier } from "./discord.js";
import { TelegramNotifier } from "./telegram.js";

export interface NotifierDeps {
  fetch?: typeof fetch;
  logger: Logger;
  resolveSecret: (ref: SecretRef) => Promise<string | undefined>;
  redactor?: Redactor;
  /** Abortable sleep used between polls (tests inject an instant one). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Build the notifiers enabled in `config.notifiers`. Secrets are resolved lazily on first use. */
export function createNotifiers(config: Config, deps: NotifierDeps): Notifier[] {
  const notifiers: Notifier[] = [];
  if (config.notifiers.telegram) notifiers.push(new TelegramNotifier(config.notifiers.telegram, deps));
  if (config.notifiers.discord) notifiers.push(new DiscordNotifier(config.notifiers.discord, deps));
  return notifiers;
}

