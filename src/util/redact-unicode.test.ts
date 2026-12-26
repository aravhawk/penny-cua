import { expect, it } from "vitest";
import { SecretRedactor } from "./redact.js";

it("can register a string cut in the middle of a surrogate pair", () => {
  const value = "fragment🙂".slice(0, -1);
  const redactor = new SecretRedactor();
  redactor.add(value);
  expect(redactor.redact(value)).toBe("[REDACTED]");
  expect(redactor.redact(JSON.stringify(value))).toBe('"[REDACTED]"');
  expect(redactor.redact(encodeURIComponent(Buffer.from(value).toString()))).toBe("[REDACTED]");
});
