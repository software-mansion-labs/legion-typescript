import { isDeepStrictEqual } from "node:util";
import { inspect } from "./messages.js";

/**
 * Why `value` does not match `schema`, or `undefined` when it does. Checks
 * the keywords structured output is written in - `type`, `enum`, `const`,
 * `properties`, `required`, `additionalProperties`, `items`, `anyOf` and
 * `oneOf` - and lets anything else through.
 */
export function schemaMismatch(
  value: unknown,
  schema: unknown,
  path = "the result",
): string | undefined {
  if (!isRecord(schema)) return undefined;

  const options = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf;
  if (
    Array.isArray(options) &&
    !options.some((option) => schemaMismatch(value, option) === undefined)
  ) {
    return `${path} matches none of the shapes the schema allows`;
  }

  if (schema.type !== undefined) {
    const types: unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => hasType(value, type))) {
      return `${path} must be ${types.map(String).join(" or ")}, got ${inspect(value)}`;
    }
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((option) => isDeepStrictEqual(option, value))
  ) {
    return `${path} must be one of ${inspect(schema.enum)}, got ${inspect(value)}`;
  }
  if ("const" in schema && !isDeepStrictEqual(schema.const, value)) {
    return `${path} must be ${inspect(schema.const)}, got ${inspect(value)}`;
  }

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const mismatch = schemaMismatch(item, schema.items, `${path}[${index}]`);
      if (mismatch !== undefined) return mismatch;
    }
  } else if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
    const missing = required.find((key) => typeof key === "string" && !Object.hasOwn(value, key));
    if (missing !== undefined) return `${path} is missing ${String(missing)}`;
    for (const [key, item] of Object.entries(value)) {
      const itemSchema = Object.hasOwn(properties, key)
        ? properties[key]
        : schema.additionalProperties;
      if (itemSchema === false) return `${path} has ${key}, which the schema does not list`;
      const mismatch = schemaMismatch(item, itemSchema, `${path}.${key}`);
      if (mismatch !== undefined) return mismatch;
    }
  }
  return undefined;
}

function hasType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
