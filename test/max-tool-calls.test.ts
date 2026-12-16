import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  defineAgent,
  defineTool,
  type EvalResult,
  execute,
  type RunningAgent,
  start,
} from "../src/index.js";
import { evalAndContinue, returns, scriptedModel } from "./support/scripted-model.js";

let calls = 0;
const Counter = defineTool({
  name: "Counter",
  description: "tick()",
  functions: { tick: () => ++calls },
});
const CountingAgent = defineAgent({
  name: "CountingAgent",
  description: "Calls a tool in a loop.",
  tools: [Counter],
});

const BUSY_LOOP = "let count = 0; for (;;) { await Counter.tick(); count++ }";
const OVER_DEFAULT = "for (let i = 0; i < 1_001; i++) await Counter.tick(); return 'done'";
const limitError = (max: number) =>
  `Counter.tick: this execution reached its limit of ${max} tool calls; narrow the query, pass a list to a function that takes one, or split the work across executions`;

const running: RunningAgent[] = [];
const textOf = (result: EvalResult): string => ("text" in result ? result.text : result.status);

beforeEach(() => {
  calls = 0;
});

afterEach(() => {
  for (const agent of running.splice(0)) agent.kill();
});

async function evaluated(code: string, options: { maxToolCalls?: number } = {}): Promise<string> {
  const agent = await start(CountingAgent, options);
  running.push(agent);
  return textOf(await agent.eval(code));
}

describe("maxToolCalls", () => {
  test("stops a turn's busy loop of tool calls, and the model reads why", async () => {
    const model = scriptedModel([evalAndContinue(BUSY_LOOP), returns("gave up")]);
    expect(await execute(CountingAgent, "count", { model, maxToolCalls: 5 })).toEqual({
      status: "ok",
      result: "gave up",
    });
    expect(model.told[1]).toContain(limitError(5));
    expect(calls).toBe(5);
  });

  test("caps agent.eval() too, at 1 000 calls by default", async () => {
    expect(await evaluated(BUSY_LOOP, { maxToolCalls: 3 })).toContain(limitError(3));
    expect(calls).toBe(3);

    calls = 0;
    expect(await evaluated(OVER_DEFAULT)).toContain(limitError(1_000));
    expect(calls).toBe(1_000);
  });

  test("Infinity disables it", async () => {
    expect(await evaluated(OVER_DEFAULT, { maxToolCalls: Number.POSITIVE_INFINITY })).toContain(
      '"done"',
    );
    expect(calls).toBe(1_001);
  });
});
