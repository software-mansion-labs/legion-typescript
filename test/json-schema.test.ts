import { describe, expect, test } from "vitest";
import { schemaMismatch } from "../src/json-schema.js";

describe("schemaMismatch", () => {
  const schema = {
    type: "object",
    required: ["kind", "count"],
    additionalProperties: false,
    properties: {
      kind: { enum: ["order", "refund"] },
      count: { type: "integer" },
      note: { type: ["string", "null"] },
      tags: { type: "array", items: { type: "string" } },
      amount: { anyOf: [{ type: "number" }, { type: "string" }] },
    },
  };

  test("accepts a value of the schema's shape", () => {
    expect(
      schemaMismatch({ kind: "order", count: 2, note: null, tags: ["a"], amount: "1.50" }, schema),
    ).toBeUndefined();
  });

  test("names the first part of a value that does not fit", () => {
    expect(schemaMismatch({ kind: "order" }, schema)).toBe("the result is missing count");
    expect(schemaMismatch({ kind: "sale", count: 1 }, schema)).toBe(
      'the result.kind must be one of [\n  "order",\n  "refund"\n], got "sale"',
    );
    expect(schemaMismatch({ kind: "order", count: 1.5 }, schema)).toBe(
      "the result.count must be integer, got 1.5",
    );
    expect(schemaMismatch({ kind: "order", count: 1, tags: ["a", 2] }, schema)).toBe(
      "the result.tags[1] must be string, got 2",
    );
    expect(schemaMismatch({ kind: "order", count: 1, amount: true }, schema)).toBe(
      "the result.amount matches none of the shapes the schema allows",
    );
    expect(schemaMismatch({ kind: "order", count: 1, extra: 1 }, schema)).toBe(
      "the result has extra, which the schema does not list",
    );
  });

  test("lets keywords it does not check through", () => {
    expect(schemaMismatch("anything", { $ref: "#/$defs/Thing" })).toBeUndefined();
    expect(schemaMismatch([1, 2, 3], { type: "array", maxItems: 1 })).toBeUndefined();
  });
});
