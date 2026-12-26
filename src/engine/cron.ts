import type { Config } from "../config/schema.js";
import type { TaskSpec } from "../types.js";
import { errorMessage, InvalidInputError } from "../util/errors.js";
import type { Logger } from "../util/logger.js";

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  /** 0-6, Sunday = 0 (7 is accepted as an alias on input). */
  daysOfWeek: ReadonlySet<number>;
  /** Field started with "*": it matches every day, so day-of-month and day-of-week are ANDed instead of ORed. */
  domWildcard: boolean;
  dowWildcard: boolean;
}

interface FieldDef {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  nameOffset?: number;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const FIELDS: readonly FieldDef[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS, nameOffset: 1 },
  { name: "day-of-week", min: 0, max: 7, names: WEEKDAYS, nameOffset: 0 },
];

function parseValue(raw: string, def: FieldDef): number {
  const named = def.names?.indexOf(raw.toUpperCase());
  if (named !== undefined && named >= 0) return named + (def.nameOffset ?? 0);
  if (!/^\d+$/.test(raw)) throw new InvalidInputError(`cron ${def.name}: invalid value "${raw}"`);
  const value = Number(raw);
  if (value < def.min || value > def.max) throw new InvalidInputError(`cron ${def.name}: ${value} is outside ${def.min}-${def.max}`);
  return value;
}

function parseField(text: string, def: FieldDef): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) throw new InvalidInputError(`cron ${def.name}: empty list item`);
    const [range = "", stepText, extra] = part.split("/");
    if (extra !== undefined) throw new InvalidInputError(`cron ${def.name}: too many "/" in "${part}"`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new InvalidInputError(`cron ${def.name}: invalid step "${stepText}"`);
      step = Number(stepText);
    }
    let start: number;
    let end: number;
    if (range === "*") {
      start = def.min;
      end = def.name === "day-of-week" ? 6 : def.max;
    } else if (range.includes("-")) {
      const [a = "", b = "", more] = range.split("-");
      if (more !== undefined) throw new InvalidInputError(`cron ${def.name}: invalid range "${range}"`);
      start = parseValue(a, def);
      end = parseValue(b, def);
      if (start > end) throw new InvalidInputError(`cron ${def.name}: range ${range} is reversed`);
    } else {
      start = parseValue(range, def);
      // "7/2" in day-of-week starts past 6: keep the start itself so the field is never empty.
      end = stepText === undefined ? start : Math.max(start, def.name === "day-of-week" ? 6 : def.max);
    }
    for (let v = start; v <= end; v += step) out.add(def.name === "day-of-week" && v === 7 ? 0 : v);
  }
  return out;
}

/** Parse a 5-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === "") throw new InvalidInputError(`cron expression must have 5 fields, got ${fields[0] === "" ? 0 : fields.length}: "${expr}"`);
  const [minutes, hours, dom, months, dow] = fields.map((f, i) => parseField(f, FIELDS[i] as FieldDef)) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return {
    minutes,
    hours,
    daysOfMonth: dom,
    months,
    daysOfWeek: dow,
    domWildcard: (fields[2] as string).startsWith("*"),
    dowWildcard: (fields[4] as string).startsWith("*"),
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zonedParts(date: Date, timeZone: string): ZonedParts {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    formatters.set(timeZone, fmt);
  }
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) map[p.type] = p.value;
  return {
    year: Number(map["year"]),
    month: Number(map["month"]),
    day: Number(map["day"]),
    hour: Number(map["hour"]) % 24,
    minute: Number(map["minute"]),
    weekday: WEEKDAY_INDEX[map["weekday"] ?? ""] ?? 0,
  };
}

function dayMatches(spec: CronSpec, p: ZonedParts): boolean {
  const domOk = spec.daysOfMonth.has(p.day);
  const dowOk = spec.daysOfWeek.has(p.weekday);
  return spec.domWildcard || spec.dowWildcard ? domOk && dowOk : domOk || dowOk;
}

function matchesParts(spec: CronSpec, p: ZonedParts): boolean {
  return spec.months.has(p.month) && dayMatches(spec, p) && spec.hours.has(p.hour) && spec.minutes.has(p.minute);
}

/** True when the wall clock of `date` in `timeZone` matches the expression (seconds are ignored). */
export function cronMatches(spec: CronSpec, date: Date, timeZone: string): boolean {
  return matchesParts(spec, zonedParts(date, timeZone));
}

const MINUTE_MS = 60_000;
const SEARCH_LIMIT_MS = 5 * 366 * 24 * 60 * MINUTE_MS;
const MAX_STEPS = 400_000;

/**
 * First matching minute strictly after `after`, or undefined when none exists within five years
 * (for example "0 0 31 2 *"). Wall times skipped by a DST jump never match.
 */
export function nextCronRun(spec: CronSpec, after: Date, timeZone: string): Date | undefined {
  let t = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = t + SEARCH_LIMIT_MS;
  for (let steps = 0; t < limit && steps < MAX_STEPS; steps++) {
    const p = zonedParts(new Date(t), timeZone);
    if (!spec.months.has(p.month) || !dayMatches(spec, p)) {
      t += Math.max(MINUTE_MS, (24 * 60 - (p.hour * 60 + p.minute) - 60) * MINUTE_MS);
    } else if (!spec.hours.has(p.hour)) {
      t += (60 - p.minute) * MINUTE_MS;
    } else if (!spec.minutes.has(p.minute)) {
      t += MINUTE_MS;
    } else {
      return new Date(t);
    }
  }
  return undefined;
}

type CronEntry = Config["schedule"]["cron"][number];

export interface SchedulerOptions {
  entries: Config["schedule"]["cron"];
  submit: (spec: TaskSpec, info: { name: string; scheduledFor: Date }) => Promise<unknown>;
  logger: Logger;
  now?: () => Date;
  /** How often to look at the clock. Defaults to 15 s. */
  tickMs?: number;
}

interface Armed {
  entry: CronEntry;
  spec: CronSpec;
  /** One date per minute of the day, so a repeated hour cannot replay earlier runs. */
  firedOn: Map<number, number>;
}

/**
 * Fires recurring tasks while the daemon runs. Each enabled entry fires at most once per matching
 * wall-clock minute; after a stall it does not replay missed minutes, and a repeated hour on DST
 * fall-back fires once. Submit errors are logged, never thrown.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private armed: Armed[] = [];
  private readonly now: () => Date;

  constructor(private readonly opts: SchedulerOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.armed = [];
    for (const entry of this.opts.entries) {
      if (!entry.enabled) continue;
      try {
        zonedParts(new Date(), entry.timezone);
        this.armed.push({ entry, spec: parseCron(entry.cron), firedOn: new Map() });
      } catch (err) {
        this.opts.logger.error("skipping cron entry", { name: entry.name, error: errorMessage(err) });
      }
    }
    if (this.armed.length === 0) return;
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 15_000);
    this.timer.unref();
    this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    const minute = new Date(Math.floor(this.now().getTime() / MINUTE_MS) * MINUTE_MS);
    for (const armed of this.armed) {
      const parts = zonedParts(minute, armed.entry.timezone);
      if (!matchesParts(armed.spec, parts)) continue;
      const slot = parts.hour * 60 + parts.minute;
      const day = Date.UTC(parts.year, parts.month - 1, parts.day);
      if (armed.firedOn.get(slot) === day) continue;
      armed.firedOn.set(slot, day);
      const { prompt, ...rest } = armed.entry.task;
      const spec = { ...rest, prompt, metadata: { ...(rest["metadata"] as Record<string, unknown> | undefined), cron: armed.entry.name } } as TaskSpec;
      this.opts.submit(spec, { name: armed.entry.name, scheduledFor: minute }).catch((err: unknown) => {
        this.opts.logger.error("cron submit failed", { name: armed.entry.name, error: errorMessage(err) });
      });
    }
  }
}
