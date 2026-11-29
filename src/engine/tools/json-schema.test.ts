import { describe, expect, it } from "vitest";
import { validateLoose } from "./json-schema.js";

const schema = {
  type: "object",
  required: ["name", "price"],
  properties: { name: { type: "string" }, price: { type: "number" }, tags: { type: "array", items: { type: "string" } }, kind: { enum: ["a", "b"] }, note: { type: ["string", "null"] } },
};

describe("validateLoose", () => {
  it("accepts conforming data", () => {
    expect(validateLoose(schema, { name: "x", price: 3, tags: ["t"], kind: "a", note: null })).toEqual([]);
    expect(validateLoose(schema, { name: "x", price: 3.5 })).toEqual([]);
  });

  it("reports missing fields, wrong types, enums and array items with paths", () => {
    const issues = validateLoose(schema, { price: "3", tags: [1], kind: "z" });
    expect(issues).toEqual(expect.arrayContaining(["$.name: required", "$.price: expected number, got string", "$.tags[0]: expected string, got integer", expect.stringContaining("$.kind: must be one of")]));
  });

  it("checks the root type and ignores keywords it does not understand", () => {
    expect(validateLoose({ type: "array" }, {})).toEqual(["$: expected array, got object"]);
    expect(validateLoose({ type: "string", format: "email", pattern: "^x" }, "nope")).toEqual([]);
    expect(validateLoose({ type: "integer" }, 1.5)).toEqual(["$: expected integer, got number"]);
    expect(validateLoose(undefined, 1)).toEqual([]);
  });
});
