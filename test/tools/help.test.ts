import { describe, expect, test } from "vitest";
import { HelpTool, toolIndex, toolReference } from "../../src/help.js";
import {
  defineAgent,
  defineTool,
  type EvalResult,
  javascriptSandbox,
  start,
} from "../../src/index.js";
import { resultValue } from "../support/scripted-model.js";
import { MathAgent, MathTool } from "../support/tools.js";

const SecretTool = defineTool({
  name: "SecretTool",
  description: "SecretTool - another agent's tool.",
  functions: { read: () => "secret" },
});
const OtherAgent = defineAgent({
  name: "OtherHelpAgent",
  description: "Has other tools.",
  tools: [SecretTool],
});

const textOf = (result: EvalResult): string => ("text" in result ? result.text : "rate limited");

async function evaluate(code: string, options = {}): Promise<unknown> {
  const agent = await start(MathAgent, options);
  try {
    return resultValue(textOf(await agent.eval(code)));
  } finally {
    await agent.stop();
  }
}

describe("Help inside the sandbox", () => {
  for (const toolDocs of ["inline", "on_demand"] as const) {
    test(`help(Name) returns a tool's reference under toolDocs: ${toolDocs}`, async () => {
      const text = (await evaluate("return Help.help(MathTool)", { toolDocs })) as string;
      expect(text).toBe(toolReference(MathTool, javascriptSandbox));
      expect(text).toContain("/** Adds two numbers. */");
    });
  }

  test("help() lists the tools, and so does help(null)", async () => {
    expect(await evaluate("return Help.help()")).toBe(toolIndex(MathAgent));
    expect(await evaluate("return Help.help(null)")).toBe(toolIndex(MathAgent));
  });

  test("help also takes the name as a string, and describes itself", async () => {
    expect(await evaluate('return Help.help("MathTool")')).toBe(
      toolReference(MathTool, javascriptSandbox),
    );
    expect(await evaluate("return Help.help(Help)")).toBe(
      toolReference(HelpTool, javascriptSandbox),
    );
  });

  test("help of an unknown tool returns the index as text, not an error", async () => {
    const text = (await evaluate('return Help.help("Nope")')) as string;
    expect(text).toBe(`No tool named "Nope". Tools:\n${toolIndex(MathAgent)}`);
  });

  test("no function takes another agent, so its tools stay unread", async () => {
    void OtherAgent;
    expect(Object.keys(HelpTool.functions)).toEqual(["help"]);
    for (const code of [
      'return Help.help("SecretTool")',
      'return Help.help({ __ref: "SecretTool" })',
      'return Help.help({ name: "SecretTool" })',
    ]) {
      const text = (await evaluate(code)) as string;
      expect(text, code).toContain('No tool named "SecretTool"');
      expect(text, code).not.toContain("another agent's tool");
    }
  });

  test("outside an agent it has nothing to describe", () => {
    expect(() => (HelpTool.functions.help as () => string)()).toThrow("runs only inside an agent");
  });
});
