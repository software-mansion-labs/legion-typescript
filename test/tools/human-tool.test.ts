import { describe, expect, test } from "vitest";
import { configure, defineAgent, execute, humanTool, start } from "../../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  returns,
  scriptedModel,
} from "../support/scripted-model.js";

function asking(options: Parameters<typeof humanTool>[0]) {
  return defineAgent({
    name: "AskingAgent",
    description: "Asks humans.",
    tools: [humanTool(options)],
  });
}

describe("HumanTool.ask", () => {
  test("works under eval_and_continue: the answer comes back to the model", async () => {
    const model = scriptedModel([
      evalAndContinue('return HumanTool.ask("What format do you prefer?")'),
      returns("ok"),
    ]);
    await execute(asking({ handler: () => "markdown" }), "ask", { model });
    expect(model.told[1]).toContain('"markdown"');
  });

  test("throws under eval_and_complete so the answer is not discarded", async () => {
    let asked = false;
    const model = scriptedModel([
      evalAndComplete('return HumanTool.ask("format?")'),
      returns("gave up"),
    ]);
    const handler = () => {
      asked = true;
      return "x";
    };
    await execute(asking({ handler }), "ask", { model });

    expect(asked).toBe(false);
    expect(model.told[1]).toContain("HumanTool.ask must run under eval_and_continue");
  });

  test("sends the question and the agent id to the handler and returns its answer", async () => {
    const seen: unknown[] = [];
    const agent = await start(
      asking({
        handler: async (question, context) => {
          seen.push(question, context.agentId, context.signal instanceof AbortSignal);
          return "blue";
        },
      }),
    );
    const result = await agent.eval('return HumanTool.ask("colour?")');
    await agent.stop();

    expect(result).toMatchObject({ status: "ok", text: expect.stringContaining('"blue"') });
    expect(seen).toEqual(["colour?", agent.id, true]);
  });

  test("times out when the handler never responds", async () => {
    const agent = await start(asking({ handler: () => new Promise(() => {}), timeout: 50 }));
    const result = await agent.eval('return HumanTool.ask("anyone?")');
    await agent.stop();
    expect(result).toMatchObject({
      status: "error",
      text: "Error: HumanTool.ask: timed out waiting for human response after 50ms",
    });
  });

  test("the timeout tells the handler to take the question back", async () => {
    let withdrawn: unknown;
    const handler = (_question: string, context: { signal: AbortSignal | undefined }) =>
      new Promise<string>(() => {
        context.signal?.addEventListener("abort", () => {
          withdrawn = context.signal?.reason;
        });
      });
    const agent = await start(asking({ handler, timeout: 50 }));
    await agent.eval('return HumanTool.ask("anyone?")');
    await agent.stop();
    expect(String(withdrawn)).toContain("timed out waiting for human response after 50ms");
  });

  test("the sandbox timeout still applies while it waits, and frees the evaluation's slot", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    try {
      for (const timeout of [undefined, 60_000]) {
        const agent = await start(asking({ handler: () => new Promise(() => {}), timeout }), {
          sandboxTimeout: 100,
        });
        const result = await agent.eval('return HumanTool.ask("anyone?")');
        expect(result).toMatchObject({
          status: "error",
          text: expect.stringContaining("timed out after 100 ms"),
        });
        expect(await agent.eval("return 1")).toMatchObject({ status: "ok" });
        await agent.stop();
      }
    } finally {
      configure({});
    }
  });

  test("a handler's failure reaches the agent as an error", async () => {
    const agent = await start(
      asking({ handler: () => Promise.reject(new Error("chat is closed")) }),
    );
    const result = await agent.eval('return HumanTool.ask("anyone?")');
    await agent.stop();
    expect(result).toMatchObject({ status: "error", text: "Error: HumanTool.ask: chat is closed" });
  });
});

test("requires a handler and is left out over MCP", () => {
  expect(() => humanTool({} as never)).toThrow("humanTool requires a handler");
  expect(humanTool({ handler: () => "x" }).mcp).toBe(false);
});
