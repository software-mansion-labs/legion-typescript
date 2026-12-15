import { afterEach, describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.js";
import { actionSchema, type Checkpoint, runExecutor } from "../src/executor.js";
import {
  defineAgent,
  execute,
  javascriptSandbox,
  type Message,
  Telemetry,
  type TelemetryEvent,
} from "../src/index.js";
import { message } from "../src/messages.js";
import {
  done,
  evalAndComplete,
  evalAndContinue,
  resultText,
  returns,
  scriptedModel,
  withTokens,
} from "./support/scripted-model.js";
import { MathAgent } from "./support/tools.js";

const detachers: (() => void)[] = [];
afterEach(() => {
  for (const detach of detachers.splice(0)) detach();
});

function collect(name: string): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  detachers.push(Telemetry.attach((event) => event.name === name && events.push(event)));
  return events;
}

function conversation(task: string): Message[] {
  return [message("system", "system prompt"), message("user", task)];
}

function run(
  steps: unknown[],
  overrides: Record<string, unknown> = {},
  extra: { checkpoint?: (checkpoint: Checkpoint) => Promise<void>; agent?: typeof MathAgent } = {},
) {
  const model = scriptedModel(steps);
  const agent = extra.agent ?? MathAgent;
  const promise = runExecutor({
    agent,
    messages: conversation("go"),
    config: resolveConfig(agent.config, { model, ...overrides }),
    sandbox: javascriptSandbox,
    bindings: undefined,
    executorState: null,
    checkpoint: extra.checkpoint,
  });
  return Object.assign(promise, { model });
}

describe("actions", () => {
  test("returns the result of a return action", async () => {
    expect(
      await execute(MathAgent, "what is 42?", { model: scriptedModel([returns("42")]) }),
    ).toEqual({
      status: "ok",
      result: "42",
    });
  });

  test("returns null for a done action", async () => {
    expect(await execute(MathAgent, "nothing", { model: scriptedModel([done]) })).toEqual({
      status: "ok",
      result: null,
    });
  });

  test("eval_and_complete runs code and returns its result", async () => {
    expect(
      await execute(MathAgent, "add", { model: scriptedModel([evalAndComplete("return 1 + 1")]) }),
    ).toEqual({
      status: "ok",
      result: "2",
    });
  });

  test("eval_and_continue chains into the next iteration with its variables", async () => {
    const model = scriptedModel([evalAndContinue("x = 10"), evalAndComplete("return x * 2")]);
    expect(await execute(MathAgent, "compute", { model })).toEqual({ status: "ok", result: "20" });
    expect(model.told[1]).toBe(`${resultText("10")}\nAvailable variables: \`x\``);
  });

  test("code calls the agent's tools", async () => {
    const model = scriptedModel([
      evalAndComplete("return MathTool.add(2, await MathTool.multiply(3, 4))"),
    ]);
    expect(await execute(MathAgent, "compute", { model })).toEqual({ status: "ok", result: "14" });
  });

  test("cancels after maxIterations", async () => {
    const model = scriptedModel(Array.from({ length: 5 }, () => evalAndContinue("return 1")));
    expect(await execute(MathAgent, "loop", { model, maxIterations: 3 })).toEqual({
      status: "cancel",
      reason: "reached_max_iterations",
    });
    expect(model.requests).toHaveLength(3);
  });

  test("retries on a code error and cancels after maxRetries", async () => {
    const model = scriptedModel(
      Array.from({ length: 5 }, () => evalAndContinue("throw new Error('boom')")),
    );
    expect(await execute(MathAgent, "fail", { model, maxRetries: 2 })).toEqual({
      status: "cancel",
      reason: "reached_max_retries",
    });
    expect(model.requests).toHaveLength(3);
    expect(model.told[1]).toBe(
      "Code execution failed:\n\nError: boom (line 1)\n\nPlease fix the error and try again.",
    );
  });

  test("a successful evaluation resets the retry count", async () => {
    const fail = evalAndContinue("throw new Error('boom')");
    const model = scriptedModel([
      fail,
      evalAndContinue("return 1"),
      fail,
      evalAndContinue("return 2"),
      fail,
      returns("ok"),
    ]);
    expect(await execute(MathAgent, "flaky", { model, maxRetries: 1 })).toEqual({
      status: "ok",
      result: "ok",
    });
  });

  test("a denying eval guard stops the code from running and reaches the agent", async () => {
    let ran = false;
    const agent = defineAgent({
      name: "GuardedAgent",
      description: "Runs guarded code.",
      tools: [MathAgent.tools[0]!],
      evalGuard: function noMultiply(code) {
        ran = true;
        return code.includes("multiply") ? { deny: "multiplication is not allowed" } : "allow";
      },
    });
    const model = scriptedModel([
      evalAndContinue("return MathTool.multiply(2, 3)"),
      evalAndComplete("return MathTool.add(2, 3)"),
    ]);

    expect(await execute(agent, "compute", { model })).toEqual({ status: "ok", result: "5" });
    expect(ran).toBe(true);
    expect(model.told[1]).toContain("refused by noMultiply: multiplication is not allowed");
  });

  test("retries a failed or malformed model response, keeping only reported usage", async () => {
    const outcome = run([
      new Error("connection reset"),
      withTokens(null, 7),
      withTokens("just text", 3),
      withTokens(returns("recovered"), 11),
    ]);
    const result = await outcome;

    expect(result.outcome).toEqual({ status: "ok", result: "recovered" });
    expect(result.turnUsage.map((entry) => entry.totalTokens)).toEqual([7, 3, 11]);
    expect(outcome.model.told[1]).toContain("LLM request failed: connection reset");
    expect(outcome.model.told[2]).toContain("LLM response object invalid");
  });

  test("an eval action without code is an error the model reads", async () => {
    const result = run([{ action: "eval_and_continue", code: "", result: "" }, returns("fixed")]);
    expect((await result).outcome).toEqual({ status: "ok", result: "fixed" });
    expect(result.model.told[1]).toContain("Unexpected action");
  });

  test("a response without an action is retried", async () => {
    const result = run([{ code: "return 1" }, returns("fixed")]);
    expect((await result).outcome).toEqual({ status: "ok", result: "fixed" });
    expect(result.model.told[1]).toContain("Response missing required 'action' field");
  });
});

describe("usage", () => {
  test("keeps the provider's usage as plain data with its receipt timestamp", async () => {
    const before = Date.now();
    const result = await run([
      {
        object: returns("42"),
        usage: {
          inputTokens: 12,
          outputTokens: 5,
          totalTokens: 17,
          inputTokenDetails: { cacheReadTokens: undefined, noCacheTokens: 12 },
        },
      },
    ]);

    expect(result.turnUsage).toHaveLength(1);
    expect(result.turnUsage[0]).toMatchObject({
      inputTokens: 12,
      outputTokens: 5,
      totalTokens: 17,
      inputTokenDetails: { noCacheTokens: 12 },
    });
    expect(result.turnUsage[0]!.at).toBeGreaterThanOrEqual(before);
    expect(result.turnUsage[0]!.at).toBeLessThanOrEqual(Date.now());
  });

  test("keeps usage in request order, flagging the request whose action ran code as one eval", async () => {
    const result = await run([
      withTokens(evalAndContinue("x = 10"), 7),
      withTokens(returns("done"), 11),
    ]);
    expect(result.turnUsage[0]).toMatchObject({ totalTokens: 7, evals: 1 });
    expect(result.turnUsage[1]).toMatchObject({ totalTokens: 11 });
    expect(result.turnUsage[1]).not.toHaveProperty("evals");
  });

  test("counts a failed evaluation as one eval", async () => {
    const result = await run([
      withTokens(evalAndComplete("throw new Error('boom')"), 7),
      withTokens(returns("recovered"), 11),
    ]);
    expect(result.outcome).toEqual({ status: "ok", result: "recovered" });
    expect(result.turnUsage.map((entry) => entry.evals)).toEqual([1, undefined]);
  });

  test("stamps each entry with the position of the message it produced", async () => {
    const result = await run([
      evalAndContinue("x = 1"),
      evalAndContinue("throw new Error('no')"),
      returns("done"),
    ]);
    expect(result.turnUsage.map((entry) => entry.messageIndex)).toEqual([2, 4, 6]);
    for (const entry of result.turnUsage) {
      expect(result.messages[entry.messageIndex as number]?.type).toBe("assistant");
    }
  });

  test("an entry names no message when the response had no object", async () => {
    const result = await run([withTokens(null, 1), withTokens(null, 2)], { maxRetries: 1 });
    expect(result.outcome).toEqual({ status: "cancel", reason: "reached_max_retries" });
    expect(result.turnUsage.map((entry) => entry.messageIndex)).toEqual([null, null]);
  });

  test("emits usage in the model request's stop event", async () => {
    const stops = collect("llm.request.stop");
    await run([withTokens(null, 7), withTokens(returns("recovered"), 11)]);

    expect(stops[0]!.metadata).toMatchObject({
      error: expect.any(String),
      usage: { totalTokens: 7, messageIndex: null },
    });
    expect(stops[1]!.metadata).toMatchObject({
      object: { action: "return" },
      usage: { totalTokens: 11 },
    });
    expect((stops[1]!.metadata.usage as { messageIndex: number }).messageIndex).toBe(
      stops[1]!.metadata.messageCount,
    );
  });
});

describe("checkpoints", () => {
  test("emits complete checkpoints for continuing and completing eval results", async () => {
    const checkpoints: Checkpoint[] = [];
    const result = await run(
      [evalAndContinue("x = 10"), evalAndComplete("return x * 2")],
      {},
      {
        checkpoint: async (checkpoint) =>
          void checkpoints.push(structuredClone(checkpoint) as Checkpoint),
      },
    );

    expect(result.outcome).toEqual({ status: "ok", result: "20" });
    expect(checkpoints.map((checkpoint) => checkpoint.executorState)).toEqual([
      { phase: "awaiting_llm", iteration: 1, retries: 0 },
      { phase: "completing", iteration: 1, retries: 0 },
    ]);
    expect(checkpoints[0]!.messages.map((entry) => entry.type)).toEqual([
      "system",
      "user",
      "assistant",
      "eval_result",
    ]);
    expect(checkpoints[0]!.bindings).toEqual({ x: 10 });
    expect(checkpoints[0]!.turnUsage).toHaveLength(1);
    expect(checkpoints[1]!.messages).toHaveLength(6);
    expect(checkpoints[1]!.turnUsage).toHaveLength(2);
  });

  test("emits the current counters after a recoverable error", async () => {
    const checkpoints: Checkpoint[] = [];
    await run(
      [evalAndContinue("x = 1"), evalAndContinue("throw new Error('no')"), returns("done")],
      {},
      {
        checkpoint: async (checkpoint) => void checkpoints.push(checkpoint),
      },
    );

    expect(checkpoints.map((checkpoint) => checkpoint.executorState)).toEqual([
      { phase: "awaiting_llm", iteration: 1, retries: 0 },
      { phase: "awaiting_llm", iteration: 1, retries: 1 },
    ]);
    expect(checkpoints[1]!.messages.at(-1)?.type).toBe("error");
    expect(checkpoints[1]!.bindings).toEqual({ x: 1 });
  });

  test("does not checkpoint a return action", async () => {
    const checkpoints: Checkpoint[] = [];
    await run(
      [returns("done")],
      {},
      { checkpoint: async (checkpoint) => void checkpoints.push(checkpoint) },
    );
    expect(checkpoints).toEqual([]);
  });

  test("a checkpoint failure fails the turn before the next model request", async () => {
    const outcome = run(
      [evalAndContinue("x = 1"), returns("never")],
      {},
      {
        checkpoint: async () => {
          throw new Error("store is down");
        },
      },
    );
    await expect(outcome).rejects.toThrow("store is down");
    expect(outcome.model.requests).toHaveLength(1);
  });

  test("continues from a checkpoint's counters, and a completing one makes no request", async () => {
    const model = scriptedModel([evalAndContinue("return 1")]);
    const config = resolveConfig(MathAgent.config, { model, maxIterations: 3 });
    const base = {
      agent: MathAgent,
      messages: conversation("go"),
      config,
      sandbox: javascriptSandbox,
      bindings: { x: 1 },
    };

    const resumed = await runExecutor({
      ...base,
      executorState: { phase: "awaiting_llm", iteration: 2, retries: 0 },
    });
    expect(resumed.outcome).toEqual({ status: "cancel", reason: "reached_max_iterations" });
    expect(model.requests).toHaveLength(1);

    const completing = await runExecutor({
      ...base,
      executorState: { phase: "completing", iteration: 1, retries: 0 },
    });
    expect(completing).toMatchObject({
      outcome: { status: "ok", result: null },
      bindings: { x: 1 },
      turnUsage: [],
    });
    expect(model.requests).toHaveLength(1);
  });
});

describe("limits on what the model reads", () => {
  test("truncates eval results and errors fed back to the model", async () => {
    const model = scriptedModel([
      evalAndContinue("return 'x'.repeat(500)"),
      evalAndContinue("throw new Error('y'.repeat(500))"),
      returns("done"),
    ]);
    await execute(MathAgent, "big", { model, maxMessageLength: 100 });

    expect(model.told[1]).toContain("[... truncated");
    expect((model.told[1] as string).length).toBeLessThan(300);
    expect(model.told[2]).toContain("[... truncated");
    expect((model.told[2] as string).length).toBeLessThan(300);
  });

  test("a model request that outlasts thinkingTimeout is aborted and retried", async () => {
    const model = scriptedModel([
      (request: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        }),
      returns("second try"),
    ]);
    expect(await execute(MathAgent, "slow", { model, thinkingTimeout: 100 })).toEqual({
      status: "ok",
      result: "second try",
    });
    expect(model.told[1]).toContain("LLM request failed");
  });
});

describe("structured output", () => {
  const ReportAgent = defineAgent<{ summary: string; score: number }>({
    name: "ReportAgent",
    description: "Reports.",
    outputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        score: { type: "number" },
        sections: {
          type: "array",
          items: { type: "object", properties: { title: { type: "string" } } },
        },
        meta: { type: "object", properties: { nested: { type: "object", properties: {} } } },
      },
    },
  });

  test("a return action passes the structured result through", async () => {
    const result = await execute(ReportAgent, "report", {
      model: scriptedModel([returns({ summary: "fine", score: 9 })]),
    });
    expect(result).toEqual({ status: "ok", result: { summary: "fine", score: 9 } });
    if (result.status === "ok") expect(result.result?.summary).toBe("fine");
  });

  test("eval_and_complete returns the code's result, not the schema's result field", async () => {
    const model = scriptedModel([
      {
        action: "eval_and_complete",
        code: "return { summary: 'from code', score: 1 }",
        result: { summary: "ignored", score: 0 },
      },
    ]);
    expect(await execute(ReportAgent, "report", { model })).toEqual({
      status: "ok",
      result: { summary: "from code", score: 1 },
    });
  });

  test("an eval_and_complete result that does not match the schema goes back to the model", async () => {
    const model = scriptedModel([
      evalAndComplete("return 2"),
      evalAndComplete("return { summary: 'fine', score: 'high' }"),
      evalAndComplete("return { summary: 'fine', score: 9, sections: [{ title: 'one' }] }"),
    ]);
    expect(await execute(ReportAgent, "report", { model })).toEqual({
      status: "ok",
      result: { summary: "fine", score: 9, sections: [{ title: "one" }] },
    });
    expect(model.told[1]).toContain("the result must be object, got 2");
    expect(model.told[2]).toContain('the result.score must be number, got "high"');
    expect(model.told[2]).toContain("without repeating what the code already did");
  });

  test("an eval_and_complete result may be null, and is written as JSON for an agent with no schema", async () => {
    expect(
      await execute(ReportAgent, "report", { model: scriptedModel([evalAndComplete("null")]) }),
    ).toEqual({ status: "ok", result: null });
    expect(
      await execute(MathAgent, "add", { model: scriptedModel([evalAndComplete("[1, 2]")]) }),
    ).toEqual({ status: "ok", result: "[1,2]" });
    expect(
      await execute(MathAgent, "add", { model: scriptedModel([evalAndComplete("'three'")]) }),
    ).toEqual({ status: "ok", result: "three" });
  });

  test("a string schema's result is written as text, then checked against the schema", async () => {
    const GradeAgent = defineAgent({
      name: "GradeAgent",
      description: "Grades.",
      outputSchema: { type: "string", enum: ["a", "b"] },
    });
    const model = scriptedModel([evalAndComplete("return 1"), evalAndComplete("return 'a'")]);
    expect(await execute(GradeAgent, "grade", { model })).toEqual({ status: "ok", result: "a" });
    expect(model.told[1]).toContain("the result must be one of");
  });

  test("a result that keeps failing the schema cancels the turn like any failure", async () => {
    const model = scriptedModel([evalAndComplete("return 2"), evalAndComplete("return 3")]);
    expect(await execute(ReportAgent, "report", { model, maxRetries: 1 })).toEqual({
      status: "cancel",
      reason: "reached_max_retries",
    });
  });

  test("closes every object of the result schema to additional properties", () => {
    const schema = actionSchema(ReportAgent, javascriptSandbox) as {
      properties: { result: Record<string, any> };
      additionalProperties: boolean;
      required: string[];
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["action", "code", "result"]);
    expect(schema.properties.result.additionalProperties).toBe(false);
    expect(schema.properties.result.properties.sections.items.additionalProperties).toBe(false);
    expect(schema.properties.result.properties.meta.properties.nested.additionalProperties).toBe(
      false,
    );
    expect(ReportAgent.outputSchema).not.toHaveProperty("additionalProperties");
  });

  test("the schema names the sandbox language and describes the allowed actions", () => {
    const schema = actionSchema(MathAgent, javascriptSandbox) as {
      properties: Record<string, { description: string; enum?: string[] }>;
    };
    expect(schema.properties.code!.description).toContain("JavaScript code to execute");
    expect(schema.properties.action!.enum).toEqual([
      "eval_and_continue",
      "eval_and_complete",
      "return",
      "done",
    ]);
    expect(schema.properties.action!.description).toContain("plain text shown to the user");
  });
});

describe("actionTypes", () => {
  const ReadOnlyAgent = defineAgent({
    name: "ReadOnlyAgent",
    description: "Only answers.",
    actionTypes: ["return", "done"],
  });

  test("a disallowed action is retried without running its code", async () => {
    const events = collect("sandbox.eval.start");
    const model = scriptedModel([evalAndComplete("return 1"), returns("answered")]);

    expect(await execute(ReadOnlyAgent, "answer", { model })).toEqual({
      status: "ok",
      result: "answered",
    });
    expect(events).toEqual([]);
    expect(model.told[1]).toContain(
      'Action "eval_and_complete" is not allowed for ReadOnlyAgent. Allowed: return, done',
    );
    expect((model.requests[0]!.schema as any).properties.action.enum).toEqual(["return", "done"]);
  });
});
