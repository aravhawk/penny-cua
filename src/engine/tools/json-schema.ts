type Schema = Record<string, unknown>;

function isRecord(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  return actual === expected || (expected === "number" && actual === "integer");
}

const MAX_ISSUES = 8;

/** JSON object member order is irrelevant, while array order is significant. */
function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => equalJson(item, b[i]));
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equalJson(a[key], b[key]));
}

/**
 * Loose JSON Schema check used to give the agent feedback about `finish_task.data`.
 * Covers type, enum, const, required, properties and items; ignores every other keyword
 * (formats, patterns, $ref, combinators), so it never rejects data a stricter validator would accept.
 */
export function validateLoose(schema: unknown, value: unknown, path = "$"): string[] {
  const issues: string[] = [];
  const visit = (s: unknown, v: unknown, at: string): void => {
    if (issues.length >= MAX_ISSUES || !isRecord(s)) return;
    const type = s["type"];
    const types = typeof type === "string" ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
    if (types.length > 0 && !types.some((t) => matchesType(v, t))) {
      issues.push(`${at}: expected ${types.join("|")}, got ${typeOf(v)}`);
      return;
    }
    if (Array.isArray(s["enum"]) && !s["enum"].some((e) => equalJson(e, v))) {
      issues.push(`${at}: must be one of ${JSON.stringify(s["enum"])}`);
    }
    if ("const" in s && !equalJson(s["const"], v)) issues.push(`${at}: must equal ${JSON.stringify(s["const"])}`);
    if (isRecord(v) && !Array.isArray(v)) {
      const required = Array.isArray(s["required"]) ? s["required"] : [];
      for (const key of required) if (typeof key === "string" && !Object.hasOwn(v, key)) issues.push(`${at}.${key}: required`);
      const props = isRecord(s["properties"]) ? s["properties"] : {};
      for (const [key, sub] of Object.entries(props)) if (Object.hasOwn(v, key)) visit(sub, v[key], `${at}.${key}`);
    }
    if (Array.isArray(v) && isRecord(s["items"])) v.forEach((item, i) => visit(s["items"], item, `${at}[${i}]`));
  };
  visit(schema, value, path);
  return issues;
}
