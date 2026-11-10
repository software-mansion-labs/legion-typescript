import { describe, expect, test } from "vitest";
import { definedAgent } from "../src/agent.js";
import { configure, DEFAULT_CONFIG, resolveConfig } from "../src/config.js";
import { defineAgent, defineTool } from "../src/index.js";
import { MathTool } from "./support/tools.js";

describe("defineAgent", () => {
  test("defaults: no tools, a string result, all four actions", () => {
    const agent = defineAgent({ name: "DefaultsAgent", description: "Does things." });
    expect(agent.tools).toEqual([]);
    expect(agent.outputSchema).toEqual({ type: "string" });
    expect(agent.actionTypes).toEqual(["eval_and_continue", "eval_and_complete", "return", "done"]);
    expect(agent.config).toEqual({});
    expect(agent.description).toBe("Does things.");
  });

  test("requires a name and a description", () => {
    expect(() => defineAgent({ name: "", description: "x" })).toThrow("must have a name");
    for (const description of ["", "   ", undefined, false]) {
      expect(() => defineAgent({ name: "Undescribed", description: description as never })).toThrow(
        "Undescribed must have a description",
      );
    }
  });

  test("refuses two tools with one name, or a tool named Help", () => {
    const other = defineTool({ name: "MathTool", functions: {} });
    expect(() =>
      defineAgent({ name: "Twice", description: "x", tools: [MathTool, other] }),
    ).toThrow("Twice lists more than one tool named MathTool");
    const help = defineTool({ name: "Help", functions: {} });
    expect(() => defineAgent({ name: "Helper", description: "x", tools: [help] })).toThrow(
      "built-in Help tool",
    );
  });

  test("keeps its own settings apart from its definition", () => {
    const agent = defineAgent({
      name: "TunedAgent",
      description: "x",
      maxIterations: 5,
      model: "google:gemini-3.5-flash",
    });
    expect(agent.config).toEqual({ maxIterations: 5, model: "google:gemini-3.5-flash" });
  });

  test("is found again by its name, which is how a stored conversation finds it", () => {
    const agent = defineAgent({ name: "FindableAgent", description: "x" });
    expect(definedAgent("FindableAgent")).toBe(agent);
    expect(definedAgent("NeverDefined")).toBeUndefined();
  });

  test("in data, an agent stands for itself by name", () => {
    expect(JSON.stringify([defineAgent({ name: "NamedAgent", description: "x" })])).toBe(
      '[{"__ref":"NamedAgent"}]',
    );
  });
});

describe("resolveConfig", () => {
  test("starts from the defaults", () => {
    expect(resolveConfig({})).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG).toMatchObject({
      model: "openai:gpt-5.6-luna",
      maxIterations: 10,
      maxRetries: 3,
      sandboxTimeout: 60_000,
      sandboxMaxMemory: 256_000_000,
      bindingScope: "turn",
      maxMessageLength: 40_000,
      maxBindingsBytes: 10_000_000,
      maxSubAgents: 10,
      subAgentIdleTimeout: 1_800_000,
      idleTimeout: Number.POSITIVE_INFINITY,
    });
  });

  test("layers the configured defaults, the agent's settings, then the overrides", () => {
    configure({ maxIterations: 4, maxRetries: 1, sandboxTimeout: 1_000 });
    try {
      expect(
        resolveConfig({ maxRetries: 2, sandboxTimeout: 2_000 }, { sandboxTimeout: 3_000 }),
      ).toMatchObject({
        maxIterations: 4,
        maxRetries: 2,
        sandboxTimeout: 3_000,
      });
    } finally {
      configure({});
    }
  });

  test("an undefined override does not erase the value below it", () => {
    expect(resolveConfig({ maxIterations: 5 }, { maxIterations: undefined }).maxIterations).toBe(5);
  });

  test("accepts Infinity and positive integers for limits, and rejects the rest", () => {
    expect(resolveConfig({ maxMessageLength: Number.POSITIVE_INFINITY }).maxMessageLength).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(resolveConfig({ maxMessageLength: 1 }).maxMessageLength).toBe(1);
    for (const value of [0, -5, 2.5, "40000", null, Number.NaN]) {
      expect(() => resolveConfig({ maxMessageLength: value as never })).toThrow(
        /expected maxMessageLength to be a positive integer or Infinity/,
      );
    }
    expect(() => resolveConfig({ maxSubAgents: -1 })).toThrow(
      /expected maxSubAgents to be a non-negative integer/,
    );
    expect(() => resolveConfig({ toolDocs: "never" as never })).toThrow(
      /expected toolDocs to be "inline" or "on_demand"/,
    );
    expect(() => resolveConfig({ bindingScope: "forever" as never })).toThrow(
      /expected bindingScope/,
    );
  });
});
