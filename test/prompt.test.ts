import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.js";
import { toolHelp, toolIndex, toolReference } from "../src/help.js";
import { agentTool, defineAgent, defineTool, humanTool, javascriptSandbox } from "../src/index.js";
import { systemPrompt } from "../src/prompt.js";
import { OrdersTool } from "./fixtures/orders-tool.js";
import { MathAgent, NoToolAgent } from "./support/tools.js";

const WeatherTool = defineTool({
  name: "WeatherTool",
  description:
    "WeatherTool - fetches current weather data.\n\n- `current(city)` - weather for a city.",
  functions: { current: (city: string) => ({ city }) },
});

const SupportAgent = defineAgent({
  name: "SupportAgent",
  description: "Helps a signed-in customer with their orders.",
  tools: [OrdersTool, WeatherTool],
});

function prompt(agent = SupportAgent, overrides = {}, options = {}) {
  return systemPrompt(agent, resolveConfig(agent.config, overrides), javascriptSandbox, options);
}

describe("the executor's prompt", () => {
  test("includes the agent's description and names the sandbox language", () => {
    expect(prompt()).toContain("## Who you are\n\nHelps a signed-in customer with their orders.");
    expect(prompt()).toContain("writing and executing JavaScript code");
    expect(prompt()).toContain("`code`: JavaScript code to execute");
  });

  test("embeds each tool: its source by default, its description when it has one", () => {
    const text = prompt();
    expect(text).toContain("## Available Tools");
    expect(text).toContain("### OrdersTool\n\n````ts\n");
    expect(text).toContain("/** The signed-in customer's orders, newest first. */");
    expect(text).toContain("### WeatherTool\n\n````\nWeatherTool - fetches current weather data.");
    expect(text).toContain("call it as `await Name.function(...)`");
    expect(text).not.toContain("### Help");
  });

  test("states the rules of the language the agent writes", () => {
    const text = prompt();
    expect(text).toContain("**Constraints:**");
    expect(text).toContain("`await` works at the top level");
    expect(text).toContain("always `await` it");
    expect(text).toContain("assign it to a global without declaring it");
    expect(text).toContain(
      "`console`, `require`, `import`, `fetch`, `process` and timers are not available",
    );
    expect(text).not.toMatch(/\bLua\b/);
  });

  test("has no tools section when the agent has no tools, and is trimmed", () => {
    const text = prompt(NoToolAgent);
    expect(text).not.toContain("## Available Tools");
    expect(text).toBe(text.trim());
  });

  test("lists the allowed actions and says what the result is", () => {
    expect(prompt()).toContain(
      '`action`: what to do - `"eval_and_continue"`, `"eval_and_complete"`, `"return"`, `"done"`',
    );
    expect(prompt()).toContain("plain text shown to the user, no JSON wrapping");

    const structured = defineAgent({
      name: "StructuredAgent",
      description: "x",
      outputSchema: { type: "object", properties: {} },
      actionTypes: ["return"],
    });
    expect(prompt(structured)).toContain("`result`: structured result");
    expect(prompt(structured)).toContain('`action`: what to do - `"return"`\n');
  });

  test("says how long variables live", () => {
    expect(prompt(SupportAgent, { bindingScope: "turn" })).toContain("within the same turn");
    expect(prompt(SupportAgent, { bindingScope: "turn" })).not.toContain("persist across turns");
    expect(prompt(SupportAgent, { bindingScope: "conversation" })).toContain(
      "Variables also persist across turns",
    );
    expect(prompt(SupportAgent, { bindingScope: "iteration" })).toContain(
      "**Variables do not persist.**",
    );
  });

  test("documents AgentTool and HumanTool in the language of the sandbox", () => {
    const agent = defineAgent({
      name: "OrchestratorAgent",
      description: "Delegates.",
      tools: [agentTool({ agents: [MathAgent, NoToolAgent] }), humanTool({ handler: () => "yes" })],
    });
    const text = prompt(agent);

    expect(text).toContain("- `MathAgent` - Does arithmetic.");
    expect(text).toContain("- `NoToolAgent` - Answers without tools.");
    expect(text).toContain("await AgentTool.call(SomeAgent,");
    expect(text).toContain("await AgentTool.parallel([");
    expect(text).toContain("await HumanTool.ask(question)");
    expect(text).not.toContain("start_link");
  });
});

describe('toolDocs: "on_demand"', () => {
  test("lists tools by name and summary instead of their source", () => {
    const text = prompt(SupportAgent, { toolDocs: "on_demand" });
    expect(text).toContain("- `OrdersTool` - OrdersTool");
    expect(text).toContain("- `WeatherTool` - WeatherTool - fetches current weather data.");
    expect(text).toContain("- `Help` - Lists the tools available to this agent");
    expect(text).not.toContain("export const OrdersTool");
    expect(text).not.toContain("### WeatherTool");
  });

  test("steers the model to Help before the first use of a tool, and keeps the rest of the prompt", () => {
    const text = prompt(SupportAgent, { toolDocs: "on_demand" });
    expect(text).toContain("Read a tool's reference with `Help.help(Name)` before you use it");
    expect(text).toContain("`Help.help()` repeats this list.");
    expect(text).toContain("**Constraints:**");
    expect(text).toContain("**Finishing actions end your run.**");
  });

  test('an explicit "inline" renders the same prompt as the default', () => {
    expect(prompt(SupportAgent, { toolDocs: "inline" })).toBe(prompt());
  });
});

describe("the MCP instructions", () => {
  test("default to listing tools by summary and leave the rules to the repl description", () => {
    const text = prompt(SupportAgent, {}, { mode: "mcp" });
    expect(text).toContain("writing JavaScript code and running it with the `repl` tool");
    expect(text).toContain("The `repl` tool description has the JavaScript rules.");
    expect(text).toContain("- `WeatherTool` - WeatherTool - fetches current weather data.");
    expect(text).toContain("call `help` with its name");
    expect(text).not.toContain("**Constraints:**");
    expect(text).not.toContain("`action`");
    expect(text).not.toContain("Finishing actions");
    expect(text).toContain("available in later `repl` calls");
  });

  test('toolDocs: "inline" renders the full tools section and the rules', () => {
    const text = prompt(SupportAgent, { toolDocs: "inline" }, { mode: "mcp" });
    expect(text).toContain("### OrdersTool");
    expect(text).toContain("**Constraints:**");
  });

  test("ignore the agent's own systemPrompt and leave excluded tools out", () => {
    const custom = defineAgent({
      name: "CustomPromptAgent",
      description: "Described.",
      systemPrompt: "custom",
      tools: [WeatherTool, OrdersTool],
    });
    expect(prompt(custom)).toBe("custom");

    const text = prompt(custom, {}, { mode: "mcp", excludedTools: [OrdersTool] });
    expect(text).toContain("Described.");
    expect(text).toContain("`WeatherTool`");
    expect(text).not.toContain("OrdersTool");
  });
});

describe("tool index and help", () => {
  test("the index is one line per tool, Help included, with no signatures or source", () => {
    expect(toolIndex(SupportAgent)).toBe(
      [
        "- `OrdersTool` - OrdersTool",
        "- `WeatherTool` - WeatherTool - fetches current weather data.",
        "- `Help` - Lists the tools available to this agent and describes one of them in full.",
      ].join("\n"),
    );
  });

  test("help returns the block the inline prompt renders for that tool", () => {
    const reference = toolHelp(SupportAgent, javascriptSandbox, "WeatherTool");
    expect(reference).toBe(toolReference(WeatherTool, javascriptSandbox));
    expect(prompt()).toContain(reference);
    expect(toolHelp(SupportAgent, javascriptSandbox, "Help")).toContain("`Help.help(Name)`");
  });

  test("an unknown or excluded name returns the index", () => {
    expect(toolHelp(SupportAgent, javascriptSandbox, "Nope")).toBe(
      `No tool named "Nope". Tools:\n${toolIndex(SupportAgent)}`,
    );
    expect(toolHelp(SupportAgent, javascriptSandbox, "OrdersTool", [OrdersTool])).toContain(
      'No tool named "OrdersTool"',
    );
  });
});
