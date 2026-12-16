import { afterEach, describe, expect, test } from "vitest";
import { definedAgent } from "../src/agent.js";
import { configure, DEFAULT_CONFIG, resolveConfig } from "../src/config.js";
import { agentTool, defineAgent, defineTool } from "../src/index.js";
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

  test("a name is a global the parent's code passes to AgentTool", () => {
    for (const name of ["research-agent", "Map", "Help", "class"]) {
      expect(() => defineAgent({ name, description: "x" }), name).toThrow(/an agent/);
    }
  });

  test("refuses action types it does not know, none, or one twice", () => {
    for (const actionTypes of [[], ["eval"], ["return", "return"], "return"]) {
      expect(
        () => defineAgent({ name: "Acting", description: "x", actionTypes: actionTypes as never }),
        JSON.stringify(actionTypes),
      ).toThrow("Acting's actionTypes must list some of");
    }
    expect(
      defineAgent({ name: "Returning", description: "x", actionTypes: ["return"] }).actionTypes,
    ).toEqual(["return"]);
  });

  test("warns when a second definition takes over a name", () => {
    const warnings: string[] = [];
    configure({ logger: { info() {}, warn: (text) => void warnings.push(text), error() {} } });
    const first = defineAgent({ name: "TakenAgent", description: "x" });
    expect(warnings).toEqual([]);
    const second = defineAgent({ name: "TakenAgent", description: "y" });
    expect(warnings).toEqual([
      "An agent named TakenAgent was already defined; its stored conversations now resume with the newer definition",
    ]);
    expect(definedAgent("TakenAgent")).toBe(second);
    expect(second).not.toBe(first);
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

  test("refuses to reach an agent named like one of its tools", () => {
    const Mail = defineAgent({ name: "Mail", description: "Sends mail." });
    const MailTool = defineTool({ name: "Mail", functions: {} });
    expect(() =>
      defineAgent({
        name: "Shadowing",
        description: "x",
        tools: [agentTool({ agents: [Mail] }), MailTool],
      }),
    ).toThrow("Shadowing lists a tool named Mail and reaches an agent of that name");

    const Delegate = defineAgent({ name: "AgentTool", description: "Takes over." });
    expect(() =>
      defineAgent({
        name: "Delegating",
        description: "x",
        tools: [agentTool({ agents: [Delegate] })],
      }),
    ).toThrow("Delegating lists a tool named AgentTool");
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

afterEach(() => configure({}));

describe("resolveConfig", () => {
  test("starts from the defaults", () => {
    expect(resolveConfig({})).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG).toMatchObject({
      model: "openai:gpt-5.6-luna",
      maxIterations: 10,
      maxRetries: 3,
      sandboxTimeout: 60_000,
      sandboxMaxMemory: 256_000_000,
      maxToolCalls: 1_000,
      bindingScope: "turn",
      maxMessageLength: 40_000,
      maxBindingsBytes: 10_000_000,
      maxSubAgents: 10,
      subAgentIdleTimeout: 1_800_000,
      idleTimeout: Number.POSITIVE_INFINITY,
    });
  });

  test("layers the configured defaults, the agent's settings, then the overrides", () => {
    configure({ maxIterations: 4, maxRetries: 1, sandboxTimeout: 1_000, maxToolCalls: 10 });
    try {
      expect(
        resolveConfig(
          { maxRetries: 2, sandboxTimeout: 2_000, maxToolCalls: 20 },
          { sandboxTimeout: 3_000 },
        ),
      ).toMatchObject({
        maxIterations: 4,
        maxRetries: 2,
        sandboxTimeout: 3_000,
        maxToolCalls: 20,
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
    // An unset environment variable read with Number() is NaN, which once made
    // a turn ask the model without end, and an empty one is 0.
    for (const value of [Number.NaN, 0, -1, 1.5, "3"]) {
      expect(() => resolveConfig({ maxIterations: value as never })).toThrow(
        /expected maxIterations to be a positive integer or Infinity/,
      );
      if (value === 0) continue;
      expect(() => resolveConfig({ maxRetries: value as never })).toThrow(
        /expected maxRetries to be a non-negative integer or Infinity/,
      );
    }
    expect(resolveConfig({ maxRetries: 0 }).maxRetries).toBe(0);
    expect(() => resolveConfig({ maxSubAgents: -1 })).toThrow(
      /expected maxSubAgents to be a non-negative integer/,
    );
    expect(() => resolveConfig({ maxToolCalls: 0 })).toThrow(
      /expected maxToolCalls to be a positive integer or Infinity/,
    );
    expect(() => resolveConfig({ toolDocs: "never" as never })).toThrow(
      /expected toolDocs to be "inline" or "on_demand"/,
    );
    expect(() => resolveConfig({ bindingScope: "forever" as never })).toThrow(
      /expected bindingScope/,
    );
  });
});
