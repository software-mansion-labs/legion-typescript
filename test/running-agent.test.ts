import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  AgentAlreadyStartedError,
  AgentMismatchError,
  AgentStoppedError,
  agentTool,
  configure,
  defineAgent,
  defineTool,
  type EvalResult,
  execute,
  image,
  imageUrl,
  javascriptSandbox,
  lookup,
  MemoryRateLimiter,
  MemoryStore,
  type Message,
  RateLimitedError,
  type RunningAgent,
  type Sandbox,
  type StorePayload,
  start,
  Telemetry,
  type TelemetryEvent,
  text,
  Vault,
} from "../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  resultText,
  returns,
  scriptedModel,
  withTokens,
} from "./support/scripted-model.js";
import { eventually, RecordingStore, ScriptedLimiter, sleep, uniqueId } from "./support/stores.js";
import { MathAgent, MathTool, NoToolAgent, SlowTool, VaultTool } from "./support/tools.js";

const warnings: string[] = [];
const logger = {
  info: () => {},
  warn: (text: string) => void warnings.push(text),
  error: (text: string) => void warnings.push(text),
};

const textOf = (result: EvalResult): string =>
  "text" in result ? result.text : `rate limited: ${result.violations.join(", ")}`;

const running: RunningAgent[] = [];
const detachers: (() => void)[] = [];

beforeEach(() => {
  warnings.length = 0;
  configure({ logger });
});

afterEach(async () => {
  for (const detach of detachers.splice(0)) detach();
  for (const agent of running.splice(0)) agent.kill();
  configure({});
});

async function started<Output>(
  ...parameters: Parameters<typeof start<Output>>
): Promise<RunningAgent<Output>> {
  const agent = await start(...parameters);
  running.push(agent as RunningAgent);
  return agent;
}

function collect(prefix: string): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  detachers.push(Telemetry.attach((event) => event.name.startsWith(prefix) && events.push(event)));
  return events;
}

const VaultAgent = defineAgent({
  name: "VaultAgent",
  description: "Reads the vault.",
  tools: [VaultTool, MathTool],
});
const SlowAgent = defineAgent({ name: "SlowAgent", description: "Waits.", tools: [SlowTool] });
const ConversationAgent = defineAgent({
  name: "ConversationAgent",
  description: "Remembers variables.",
  tools: [MathTool],
  bindingScope: "conversation",
});

describe("conversation", () => {
  test("keeps the conversation history across calls", async () => {
    const model = scriptedModel([returns("Paris"), returns("2 million")]);
    const agent = await started(NoToolAgent, { model });

    expect(await agent.call("capital of France?")).toEqual({ status: "ok", result: "Paris" });
    expect(await agent.call("and its population?")).toEqual({ status: "ok", result: "2 million" });

    expect(agent.messages.map((entry) => entry.type)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(agent.messages[1]?.content).toBe("capital of France?");
    expect(model.requests[1]?.messages).toHaveLength(4);
    expect(agent.messages.every((entry) => typeof entry.at === "number")).toBe(true);
  });

  test("start options override the agent's own settings, which override the configured ones", async () => {
    configure({ logger, maxIterations: 1, maxRetries: 0 });
    const TwoStepAgent = defineAgent({
      name: "TwoStepAgent",
      description: "Loops.",
      maxIterations: 2,
    });
    const steps = () =>
      scriptedModel([
        evalAndContinue("return 1"),
        evalAndContinue("return 2"),
        evalAndContinue("return 3"),
        returns("done"),
      ]);

    expect(await execute(NoToolAgent, "go", { model: steps() })).toMatchObject({
      reason: "reached_max_iterations",
    });
    const twoSteps = steps();
    expect(await execute(TwoStepAgent, "go", { model: twoSteps })).toMatchObject({
      reason: "reached_max_iterations",
    });
    expect(twoSteps.requests).toHaveLength(2);
    expect(await execute(TwoStepAgent, "go", { model: steps(), maxIterations: 5 })).toEqual({
      status: "ok",
      result: "done",
    });
  });

  test("the system prompt reflects the binding scope the agent was started with", async () => {
    const agent = await started(MathAgent, { bindingScope: "conversation" });
    expect(agent.messages[0]?.content).toContain("Variables also persist across turns");
    expect((await started(MathAgent)).messages[0]?.content).not.toContain(
      "Variables also persist across turns",
    );
  });

  test("a custom systemPrompt wins over the generated one", async () => {
    const CustomAgent = defineAgent({
      name: "CustomAgent",
      description: "Custom.",
      systemPrompt: () => "You are custom.",
    });
    expect((await started(CustomAgent)).messages[0]?.content).toBe("You are custom.");
  });

  test("calls are handled one at a time, in order", async () => {
    const order: string[] = [];
    const model = scriptedModel([
      async () => {
        order.push("first started");
        await sleep(100);
        order.push("first finished");
        return returns("one");
      },
      () => {
        order.push("second started");
        return returns("two");
      },
    ]);
    const agent = await started(NoToolAgent, { model });

    const results = await Promise.all([agent.call("one"), agent.call("two")]);
    expect(
      results.map((result) => (result.status === "ok" ? result.result : result.reason)),
    ).toEqual(["one", "two"]);
    expect(order).toEqual(["first started", "first finished", "second started"]);
  });

  test("cast returns at once and runs the message as a turn", async () => {
    const model = scriptedModel([returns("done")]);
    const agent = await started(NoToolAgent, { model });

    agent.cast("generate the report");
    expect(agent.messages).toHaveLength(1);
    await eventually(() => agent.messages.length === 3);
    expect(agent.messages[1]?.content).toBe("generate the report");
  });

  test("emits started and stopped events", async () => {
    const events = collect("agent.st");
    const agent = await started(NoToolAgent);
    await agent.stop();

    expect(events.map((event) => event.name)).toEqual(["agent.started", "agent.stopped"]);
    expect(events[0]?.metadata).toEqual({ agent: "NoToolAgent", agentId: agent.id });
    expect(agent.running).toBe(false);
  });

  test("a turn is a span with its iterations, status and result", async () => {
    const events = collect("agent.message");
    const iterations = collect("iteration.stop");
    const agent = await started(MathAgent, {
      model: scriptedModel([evalAndContinue("x = 1"), returns("done")]),
    });
    await agent.call("go");

    expect(events.map((event) => event.name)).toEqual([
      "agent.message.start",
      "agent.message.stop",
    ]);
    expect(events[0]?.metadata).toMatchObject({
      agent: "MathAgent",
      agentId: agent.id,
      message: "go",
    });
    expect(events[1]?.metadata).toMatchObject({ iterations: 2, status: "ok", result: "done" });
    expect(events[1]?.measurements.duration).toBeGreaterThanOrEqual(0);
    expect(iterations.map((event) => event.metadata.action)).toEqual([
      "eval_and_continue",
      "return",
    ]);
  });
});

describe("message shapes", () => {
  test("passes content parts through to the model unchanged", async () => {
    const model = scriptedModel([returns("a cat"), returns("a dog"), returns("a bird")]);
    const agent = await started(NoToolAgent, { model });
    const pixels = new Uint8Array([1, 2, 3]);

    await agent.call([text("what is this?"), image(pixels, "image/png")]);
    expect(model.told[0]).toEqual([
      { type: "text", text: "what is this?" },
      { type: "image", data: "AQID", mediaType: "image/png" },
    ]);

    await agent.call(image(pixels, "image/png"));
    expect(model.told[1]).toEqual([{ type: "image", data: "AQID", mediaType: "image/png" }]);

    await agent.call(imageUrl("https://example.com/cat.png"));
    expect(model.told[2]).toEqual([{ type: "image_url", url: "https://example.com/cat.png" }]);
  });

  test("renders any other value as text", async () => {
    const model = scriptedModel([returns("ok"), returns("ok")]);
    const agent = await started(NoToolAgent, { model });

    await agent.call({ order: 7, items: ["hoodie"] });
    expect(JSON.parse(model.told[0] as string)).toEqual({ order: 7, items: ["hoodie"] });
    await agent.call(42);
    expect(model.told[1]).toBe("42");
  });

  test("an object that only has a part's type is data, not a part", async () => {
    const model = scriptedModel([returns("ok"), returns("ok")]);
    const agent = await started(NoToolAgent, { model });

    await agent.call({ type: "text", body: "a domain object" });
    expect(JSON.parse(model.told[0] as string)).toEqual({ type: "text", body: "a domain object" });
    await agent.call([text("look"), { type: "image", url: "not an image part" }]);
    expect(typeof model.told[1]).toBe("string");
  });
});

describe("maxMessageLength", () => {
  test("truncates text input longer than the limit, and only then", async () => {
    const model = scriptedModel([returns("ok"), returns("ok")]);
    const agent = await started(NoToolAgent, { model, maxMessageLength: 10 });

    await agent.call("x".repeat(25));
    expect(model.told[0]).toBe(`${"x".repeat(10)}\n\n[... truncated 15 bytes ...]`);
    await agent.call("short");
    expect(model.told[1]).toBe("short");
  });

  test("never cuts through a character", async () => {
    const model = scriptedModel([returns("ok")]);
    const agent = await started(NoToolAgent, { model, maxMessageLength: 5 });

    await agent.call("ééééé");
    expect(model.told[0]).toBe("éé\n\n[... truncated 6 bytes ...]");
  });

  test("truncates text parts of multipart content individually and leaves images alone", async () => {
    const model = scriptedModel([returns("ok")]);
    const agent = await started(NoToolAgent, { model, maxMessageLength: 4 });
    const picture = image(new Uint8Array(64), "image/png");

    await agent.call([text("abcdefgh"), picture, text("ok")]);
    expect(model.told[0]).toEqual([
      { type: "text", text: "abcd\n\n[... truncated 4 bytes ...]" },
      picture,
      { type: "text", text: "ok" },
    ]);
  });

  test("Infinity disables truncation, and the default is 40 000 bytes", async () => {
    const model = scriptedModel([returns("ok"), returns("ok")]);
    const long = "x".repeat(50_000);

    await (await started(NoToolAgent, { model, maxMessageLength: Number.POSITIVE_INFINITY })).call(
      long,
    );
    expect(model.told[0]).toBe(long);
    await (await started(NoToolAgent, { model })).call(long);
    expect(model.told[1]).toBe(`${"x".repeat(40_000)}\n\n[... truncated 10000 bytes ...]`);
  });

  test("start refuses a limit that is not a positive integer or Infinity", async () => {
    for (const [key, value] of [
      ["maxMessageLength", 0],
      ["maxMessageLength", -1],
      ["maxMessageLength", 1.5],
      ["idleTimeout", 0],
      ["maxBindingsBytes", "many"],
      ["subAgentIdleTimeout", 0],
      ["maxSubAgents", -1],
    ] as const) {
      await expect(start(NoToolAgent, { [key]: value } as never), key).rejects.toThrow(
        new RegExp(`expected ${key} to be`),
      );
    }
    await expect(start(NoToolAgent, { toolDocs: "sometimes" } as never)).rejects.toThrow(
      /expected toolDocs/,
    );
    await (await started(NoToolAgent, { maxSubAgents: 0 })).stop();
  });

  test("start warns about unknown options", async () => {
    await started(NoToolAgent, { maxIteratons: 3 } as never);
    expect(warnings).toContain("Unknown Legion options: maxIteratons");
  });
});

describe("persistence", () => {
  test("brackets each turn with running and idle status writes", async () => {
    const store = new RecordingStore();
    const agent = await started(NoToolAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([returns("hi")]),
    });
    await agent.call("hello");

    expect(store.saves.map((save) => save.status)).toEqual([undefined, "running", "idle"]);
    expect((await store.get(agent.id))?.status).toBe("idle");
  });

  test("saves identity at start, the user message before the turn and the conversation after it", async () => {
    const store = new RecordingStore();
    let seenBeforeAnswer: Message[] | undefined;
    const model = scriptedModel([
      async () => {
        seenBeforeAnswer = (await store.get(agentId))?.conversationState?.messages;
        return returns("hi");
      },
    ]);
    const agentId = uniqueId();
    const agent = await started(NoToolAgent, { store, agentId, model });
    await agent.call("hello");

    const [identity, before, after] = store.saves;
    expect(identity).toMatchObject({ agentId, agent: "NoToolAgent", usage: [] });
    expect(identity?.startedAt).toBeInstanceOf(Date);
    expect(identity?.conversationState).toBeUndefined();
    expect(seenBeforeAnswer?.map((entry) => entry.content)).toEqual(["hello"]);
    expect(before?.conversationState).toMatchObject({
      executorState: null,
      messages: [{ type: "user", content: "hello" }],
    });
    expect(after?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
    ]);
    expect(after?.conversationState?.messages.some((entry) => entry.type === "system")).toBe(false);
  });

  test("accumulates timestamped usage across turns, naming the stored message each request produced", async () => {
    const store = new RecordingStore();
    const model = scriptedModel([
      withTokens(evalAndContinue("x = 1"), 5),
      withTokens(returns("one"), 7),
      withTokens(returns("two"), 11),
    ]);
    const agent = await started(MathAgent, { store, agentId: uniqueId(), model });
    await agent.call("first");
    await agent.call("second");

    const stored = await store.get(agent.id);
    expect(stored?.usage?.map((entry) => entry.totalTokens)).toEqual([5, 7, 11]);
    expect(stored?.usage?.map((entry) => entry.evals)).toEqual([1, undefined, undefined]);
    for (const entry of stored?.usage ?? []) {
      expect(stored?.conversationState?.messages[entry.messageIndex as number]?.type).toBe(
        "assistant",
      );
      expect(typeof entry.at).toBe("number");
    }
  });

  test("usage of a cancelled turn names no message", async () => {
    const store = new RecordingStore();
    const model = scriptedModel([withTokens(null, 3), withTokens(returns("next"), 4)]);
    const agent = await started(NoToolAgent, { store, agentId: uniqueId(), model, maxRetries: 0 });

    expect(await agent.call("first")).toMatchObject({
      status: "cancel",
      reason: "reached_max_retries",
    });
    await agent.call("second");

    const stored = await store.get(agent.id);
    expect(stored?.usage?.map((entry) => entry.messageIndex)).toEqual([null, 2]);
    expect(stored?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "user",
      "user",
      "assistant",
    ]);
  });

  test("a restored conversation adds only new usage", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    const first = await started(NoToolAgent, {
      store,
      agentId,
      model: scriptedModel([withTokens(returns("one"), 5)]),
    });
    await first.call("first");
    await first.stop();

    const second = await started(NoToolAgent, {
      store,
      agentId,
      model: scriptedModel([withTokens(returns("two"), 7)]),
    });
    await second.call("second");
    expect((await store.get(agentId))?.usage?.map((entry) => entry.totalTokens)).toEqual([5, 7]);
  });

  test("does not record usage when trackUsage is off", async () => {
    const store = new RecordingStore();
    configure({ logger, trackUsage: false });
    const agent = await started(NoToolAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([withTokens(returns("one"), 5)]),
    });
    await agent.call("first");

    expect(store.saves.every((save) => save.usage === undefined)).toBe(true);
    expect((await store.get(agent.id))?.usage).toEqual([]);
  });

  test("does not persist variables under the default turn scope", async () => {
    const store = new RecordingStore();
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([evalAndContinue("x = 1"), returns("done")]),
    });
    await agent.call("go");
    expect((await store.get(agent.id))?.conversationState?.bindings).toBeUndefined();
  });

  test("a step store saves a complete checkpoint after eval_and_continue", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([
        withTokens(evalAndContinue("x = 10"), 5),
        withTokens(returns("done"), 7),
      ]),
    });
    await agent.call("go");

    const [, userSave, checkpoint, final] = store.saves;
    expect(store.saves).toHaveLength(4);
    expect(userSave?.status).toBe("running");
    expect(checkpoint?.status).toBeUndefined();
    expect(checkpoint).toMatchObject({
      conversationState: {
        bindings: { x: 10 },
        executorState: { phase: "awaiting_llm", iteration: 1, retries: 0 },
      },
    });
    expect(checkpoint?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "eval_result",
    ]);
    expect(checkpoint?.usage).toMatchObject([{ totalTokens: 5, evals: 1, messageIndex: 1 }]);
    expect(final).toMatchObject({ status: "idle", conversationState: { executorState: null } });
    expect(final?.conversationState?.bindings).toBeUndefined();
    expect(final?.usage).toHaveLength(2);
  });

  test("a step store saves eval_and_complete before the final snapshot, and retry state after an error", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([evalAndContinue("throw new Error('no')"), evalAndComplete("return 2")]),
    });
    await agent.call("go");

    expect(store.saves.map((save) => save.conversationState?.executorState)).toEqual([
      undefined,
      null,
      { phase: "awaiting_llm", iteration: 0, retries: 1 },
      { phase: "completing", iteration: 0, retries: 0 },
      null,
    ]);
    expect(store.saves[2]?.conversationState?.messages.at(-1)?.type).toBe("error");
  });

  test("a step store keeps conversation variables in the final snapshot and drops iteration ones", async () => {
    const steps = () => scriptedModel([evalAndContinue("x = 10"), returns("done")]);
    const store = new RecordingStore({ persistenceFrequency: "step" });

    const kept = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: steps(),
      bindingScope: "conversation",
    });
    await kept.call("go");
    expect((await store.get(kept.id))?.conversationState?.bindings).toEqual({ x: 10 });

    const dropped = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: steps(),
      bindingScope: "iteration",
    });
    await dropped.call("go");
    const checkpoint = store.saves
      .filter((save) => save.agentId === dropped.id)
      .find((save) => save.conversationState?.executorState);
    expect(checkpoint?.conversationState?.bindings).toBeUndefined();
  });

  test("a step store adds no checkpoint for return", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([returns("done")]),
    });
    await agent.call("go");
    expect(store.saves).toHaveLength(3);
  });

  test("a failing checkpoint fails the turn", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      model: scriptedModel([
        () => {
          store.failing = true;
          return evalAndContinue("x = 1");
        },
        returns("never"),
      ]),
    });
    await expect(agent.call("go")).rejects.toThrow("store is down");
  });

  test("restores the conversation under a fresh system prompt after a restart", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    const first = await started(NoToolAgent, {
      store,
      agentId,
      model: scriptedModel([returns("Paris")]),
    });
    await first.call("capital of France?");
    await first.stop();

    const model = scriptedModel([returns("2 million")]);
    const second = await started(NoToolAgent, {
      store,
      agentId,
      model,
      bindingScope: "conversation",
    });
    expect(second.messages.map((entry) => entry.type)).toEqual(["system", "user", "assistant"]);
    expect(second.messages[0]?.content).toContain("Variables also persist across turns");

    await second.call("and its population?");
    expect(model.requests[0]?.messages.map((entry) => entry.content).slice(1, 3)).toEqual([
      "capital of France?",
      JSON.stringify(returns("Paris")),
    ]);
  });

  test("restores conversation-scoped variables after a restart", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    const first = await started(ConversationAgent, {
      store,
      agentId,
      model: scriptedModel([evalAndComplete("x = 42; return x")]),
    });
    expect(await first.call("set x")).toEqual({ status: "ok", result: "42" });
    await first.stop();

    const second = await started(ConversationAgent, {
      store,
      agentId,
      model: scriptedModel([evalAndComplete("return x + 1")]),
    });
    expect(await second.call("use x")).toEqual({ status: "ok", result: "43" });
  });

  test("generates an id when none is given, and uses a configured store", async () => {
    const store = new RecordingStore();
    configure({ logger, store });

    const agent = await started(NoToolAgent);
    expect(agent.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await store.get(agent.id))?.agent).toBe("NoToolAgent");

    const named = await started(NoToolAgent, { agentId: uniqueId("configured") });
    expect((await store.get(named.id))?.agent).toBe("NoToolAgent");
  });

  test("an agentId needs a store and must be a well-formed string", async () => {
    await expect(start(NoToolAgent, { agentId: "user-42" })).rejects.toThrow(
      "agentId requires a store",
    );
    const store = new RecordingStore();
    for (const agentId of [42, "", "\ud800", null]) {
      await expect(start(NoToolAgent, { store, agentId: agentId as never })).rejects.toThrow(
        /agentId must be/,
      );
    }
    expect(() => lookup(42 as never)).toThrow(/agentId must be/);
  });

  test("an id belongs to one live agent; concurrent starts choose one owner", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () => start(NoToolAgent, { store, agentId })),
    );

    const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
    const losers = attempts.filter((attempt) => attempt.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(4);
    const owner = (winners[0] as PromiseFulfilledResult<RunningAgent>).value;
    running.push(owner);
    for (const loser of losers) {
      expect((loser as PromiseRejectedResult).reason).toBeInstanceOf(AgentAlreadyStartedError);
      expect(((loser as PromiseRejectedResult).reason as AgentAlreadyStartedError).agent).toBe(
        owner,
      );
    }
    expect(lookup(agentId)).toBe(owner);

    await owner.stop();
    expect(lookup(agentId)).toBeUndefined();
  });

  test("execute sends the task to the live agent that owns the id and leaves it running", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    const model = scriptedModel([returns("one"), returns("two")]);
    const agent = await started(NoToolAgent, { store, agentId, model });
    await agent.call("first");

    expect(await execute(NoToolAgent, "second", { store, agentId })).toEqual({
      status: "ok",
      result: "two",
    });
    expect(agent.running).toBe(true);
    expect(agent.messages).toHaveLength(5);
  });

  test("a one-off execute saves its snapshot before stopping", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    await execute(NoToolAgent, "hello", { store, agentId, model: scriptedModel([returns("hi")]) });

    expect(lookup(agentId)).toBeUndefined();
    expect(await store.get(agentId)).toMatchObject({ status: "idle", agent: "NoToolAgent" });
    expect((await store.get(agentId))?.conversationState?.messages).toHaveLength(2);
  });

  test("another agent cannot start under an id with a stored conversation", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    await execute(NoToolAgent, "hello", { store, agentId, model: scriptedModel([returns("hi")]) });

    const attempt = start(MathAgent, { store, agentId });
    await expect(attempt).rejects.toThrow(AgentMismatchError);
    await expect(attempt).rejects.toMatchObject({ stored: "NoToolAgent" });
    expect(lookup(agentId)).toBeUndefined();
  });

  test("a call that reaches an agent while its start fails never runs on that conversation", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId();
    await execute(NoToolAgent, "hello", { store, agentId, model: scriptedModel([returns("hi")]) });
    const before = await store.get(agentId);

    const model = scriptedModel([returns("math answered"), returns("math answered")]);
    const outcomes = await Promise.allSettled([
      execute(MathAgent, "first", { store, agentId, model }),
      execute(MathAgent, "second", { store, agentId, model }),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect((outcomes[0] as PromiseRejectedResult).reason).toBeInstanceOf(AgentMismatchError);
    expect((outcomes[1] as PromiseRejectedResult).reason).toBeInstanceOf(AgentStoppedError);
    expect(model.requests).toHaveLength(0);
    expect(await store.get(agentId)).toEqual(before);
    expect(lookup(agentId)).toBeUndefined();
  });
});

describe("binding scope", () => {
  test("a turn under turn scope drops its own variables and keeps those eval made", async () => {
    const agent = await started(MathAgent, {
      model: scriptedModel([evalAndComplete("y = 7; return y")]),
    });

    await agent.eval("x = 1");
    expect(await agent.call("set y")).toEqual({ status: "ok", result: "7" });

    const result = await agent.eval("return [x, typeof y]");
    expect(textOf(result)).toContain('[\n  1,\n  "undefined"\n]');
    expect(textOf(result)).toContain("Available variables: `x`");
  });

  test("a turn under turn scope reads the variables eval made and cannot change them", async () => {
    const agent = await started(MathAgent, {
      model: scriptedModel([evalAndComplete("x = x + 1; return x")]),
    });

    await agent.eval("x = 1");
    expect(await agent.call("bump x")).toEqual({ status: "ok", result: "2" });
    expect(textOf(await agent.eval("return x"))).toBe(
      `${resultText("1")}\nAvailable variables: \`x\``,
    );
  });

  test("variables persist across turns under conversation scope", async () => {
    const agent = await started(ConversationAgent, {
      model: scriptedModel([evalAndComplete("x = 42; return x"), evalAndComplete("return x + 1")]),
    });
    expect(await agent.call("set x")).toEqual({ status: "ok", result: "42" });
    expect(await agent.call("use x")).toEqual({ status: "ok", result: "43" });
  });

  test("variables reset after every execution under iteration scope", async () => {
    const model = scriptedModel([
      evalAndContinue("x = 1; return x"),
      evalAndComplete("return typeof x"),
    ]);
    const agent = await started(MathAgent, { model, bindingScope: "iteration" });

    expect(await agent.call("go")).toEqual({ status: "ok", result: "undefined" });
    expect(model.told[1]).toBe(resultText("1"));
    await agent.eval("z = 1");
    expect(textOf(await agent.eval("return typeof z"))).toBe(resultText('"undefined"'));
  });

  test("an execution whose variables would exceed maxBindingsBytes fails and the previous ones stand", async () => {
    const agent = await started(MathAgent, { maxBindingsBytes: 200 });
    await agent.eval("small = 1");

    const result = await agent.eval("big = 'x'.repeat(500)");
    expect(result.status).toBe("error");
    expect(textOf(result)).toMatch(/variables would take \d+ bytes, over the 200 byte limit/);
    expect(textOf(await agent.eval("return [small, typeof big]"))).toContain('"undefined"');
  });
});

describe("eval", () => {
  test("runs code without a model and keeps variables between calls", async () => {
    const model = scriptedModel([]);
    const agent = await started(MathAgent, { model });

    expect(await agent.eval("x = await MathTool.add(1, 2)")).toEqual({
      status: "ok",
      text: `${resultText("3")}\nAvailable variables: \`x\``,
    });
    expect(textOf(await agent.eval("return x * 2"))).toContain("6");
    expect(await agent.eval("return (")).toMatchObject({
      status: "error",
      text: expect.stringContaining("SyntaxError"),
    });
    expect(model.requests).toHaveLength(0);
  });

  test("saves every step - the code, then its result or error - and never as running", async () => {
    const store = new RecordingStore();
    const agent = await started(MathAgent, { store, agentId: uniqueId() });
    await agent.eval("x = 1");
    await agent.eval("throw new Error('no')");

    const stored = await store.get(agent.id);
    expect(stored?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "assistant",
      "eval_result",
      "assistant",
      "error",
    ]);
    expect(JSON.parse(stored?.conversationState?.messages[0]?.content as string)).toEqual({
      action: "eval_and_continue",
      code: "x = 1",
    });
    expect(stored?.conversationState?.bindings).toEqual({ x: 1 });
    expect(store.saves.map((save) => save.status)).toEqual([undefined, "idle", "idle"]);
  });

  test("records one eval per call in usage, for maxEvals to count", async () => {
    const store = new RecordingStore();
    const agent = await started(MathAgent, { store, agentId: uniqueId() });
    const before = Date.now();
    await agent.eval("return 1");
    await agent.eval("return 2");

    const usage = (await store.get(agent.id))?.usage ?? [];
    expect(usage.map((entry) => [entry.evals, entry.messageIndex])).toEqual([
      [1, 0],
      [1, 2],
    ]);
    expect(usage.every((entry) => entry.at >= before)).toBe(true);
  });

  test("tools read the vault the agent was started with, and a per-call vault holds for that call only", async () => {
    const agent = await started(VaultAgent, { vault: { currentUser: "ada" } });

    expect(textOf(await agent.eval("return VaultTool.read('currentUser')"))).toContain('"ada"');
    expect(
      textOf(
        await agent.eval("return VaultTool.read('currentUser')", {
          vault: { currentUser: "grace", tenant: "acme" },
        }),
      ),
    ).toContain('"grace"');
    expect(
      textOf(
        await agent.eval(
          "return [await VaultTool.read('currentUser'), await VaultTool.read('tenant')]",
        ),
      ),
    ).toContain('[\n  "ada",\n  null\n]');
  });

  test("a per-call vault cannot replace the keys Legion sets", async () => {
    const agent = await started(VaultAgent);
    const result = await agent.eval("return VaultTool.agentId()", {
      vault: { agentId: "someone-else", parentAgentId: "nobody" },
    });
    expect(textOf(result)).toContain(JSON.stringify(agent.id));
  });

  test("a rejected call runs nothing and saves nothing", async () => {
    const store = new RecordingStore();
    const limiter = new ScriptedLimiter();
    const identity = { user: uniqueId() };
    const events = collect("sandbox.eval");
    const agent = await started(MathAgent, {
      store,
      agentId: uniqueId(),
      rateLimit: { limiter, rules: [{ identity, policy: { windowMs: 1_000, maxTokens: 5 } }] },
    });
    const saved = store.saves.length;

    limiter.deny(identity);
    expect(await agent.eval("x = 1")).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxTokens"],
    });
    expect(store.saves).toHaveLength(saved);
    expect(events).toEqual([]);
    expect(agent.messages).toHaveLength(1);
  });

  test("an agent whose actionTypes allow no evaluation refuses, before the rate limit", async () => {
    const ReadOnly = defineAgent({
      name: "EvalReadOnlyAgent",
      description: "Only answers.",
      actionTypes: ["return", "done"],
    });
    const limiter = new ScriptedLimiter();
    const agent = await started(ReadOnly, {
      rateLimit: { limiter, rules: [{ identity: {}, policy: { windowMs: 1_000 } }] },
    });
    limiter.enforced.length = 0;

    expect(await agent.eval("return 1")).toEqual({
      status: "error",
      text: "EvalReadOnlyAgent runs no code: its actionTypes allow no evaluation",
    });
    expect(limiter.enforced).toEqual([]);
    expect(agent.messages).toHaveLength(1);
  });

  test("a call whose caller gave up while it waited is skipped", async () => {
    const agent = await started(SlowAgent);
    const busy = agent.eval("return SlowTool.wait(300)");
    const abandoned = agent.eval("ran = true", { timeout: 50 });

    await expect(abandoned).rejects.toThrow(/timed out|timeout|aborted/i);
    await busy;
    expect(textOf(await agent.eval("return typeof ran"))).toContain('"undefined"');
    expect(agent.messages.filter((entry) => entry.type === "assistant")).toHaveLength(2);
  });

  test("code over maxMessageLength or with broken Unicode is refused and not kept", async () => {
    const agent = await started(MathAgent, { maxMessageLength: 20 });

    expect(await agent.eval(`return "${"x".repeat(30)}"`)).toEqual({
      status: "error",
      text: "The code is 39 bytes, over the 20 byte limit; send less at a time",
    });
    expect(await agent.eval('"\ud800"')).toEqual({
      status: "error",
      text: "The code is not well-formed text",
    });
    expect(agent.messages).toHaveLength(1);
  });

  test("requireAgent and requireSandbox refuse an agent that runs something else", async () => {
    const otherSandbox: Sandbox = { ...javascriptSandbox, language: "Other" };
    const agent = await started(MathAgent);

    expect(textOf(await agent.eval("return 1", { requireAgent: NoToolAgent }))).toBe(
      "This call requires NoToolAgent; the agent it reached is MathAgent",
    );
    expect(textOf(await agent.eval("return 1", { requireSandbox: otherSandbox }))).toBe(
      "This call requires the Other sandbox; MathAgent runs JavaScript",
    );
    expect(
      (await agent.eval("return 1", { requireAgent: MathAgent, requireSandbox: javascriptSandbox }))
        .status,
    ).toBe("ok");
    expect(agent.messages).toHaveLength(3);
  });

  test("excludeTools leaves tools out of that call only", async () => {
    const agent = await started(VaultAgent);

    const excluded = await agent.eval(
      "return [typeof MathTool, typeof VaultTool, await Help.help()]",
      { excludeTools: [MathTool] },
    );
    expect(textOf(excluded)).toContain('"undefined",\n  "object"');
    expect(textOf(excluded)).not.toContain("MathTool");

    const byPredicate = await agent.eval("return typeof VaultTool", {
      excludeTools: (tool) => tool.name === "VaultTool",
    });
    expect(textOf(byPredicate)).toContain('"undefined"');
    expect(textOf(await agent.eval("return MathTool.add(1, 1)"))).toContain("2");
  });

  test("a step that cannot be saved is an error and is forgotten, but still counts", async () => {
    const store = new RecordingStore();
    const agent = await started(MathAgent, { store, agentId: uniqueId() });
    await agent.eval("kept = 1");

    store.failing = true;
    expect(await agent.eval("lost = 2")).toEqual({
      status: "error",
      text: "The code ran, but the step could not be saved. Its effects stand; its variables were discarded and do not exist.",
    });
    store.failing = false;

    expect(agent.messages).toHaveLength(3);
    expect(textOf(await agent.eval("return [kept, typeof lost]"))).toContain('"undefined"');
    expect((await store.get(agent.id))?.usage?.map((entry) => entry.messageIndex)).toEqual([
      0,
      null,
      2,
    ]);
  });

  test("runs as eval_and_continue, whatever action the last turn left behind", async () => {
    const { humanTool } = await import("../src/index.js");
    const AskingAgent = defineAgent({
      name: "AskingAgent",
      description: "Asks.",
      tools: [humanTool({ handler: () => "blue" })],
    });
    const agent = await started(AskingAgent, {
      model: scriptedModel([evalAndComplete("return 1")]),
    });
    await agent.call("go");
    expect(textOf(await agent.eval("return HumanTool.ask('colour?')"))).toContain('"blue"');
  });
});

describe("lifecycle", () => {
  test("stops once nobody has called for idleTimeout, counted from the last call", async () => {
    const agent = await started(NoToolAgent, {
      idleTimeout: 150,
      model: scriptedModel([returns("hi")]),
    });
    await sleep(100);
    await agent.call("hello");
    await sleep(100);
    expect(agent.running).toBe(true);
    await agent.stopped;
    expect(agent.running).toBe(false);
    expect(lookup(agent.id)).toBeUndefined();
  });

  test("an idle timer never stops an agent mid-turn", async () => {
    const agent = await started(SlowAgent, { idleTimeout: 50 });
    expect(textOf(await agent.eval("return SlowTool.wait(200)"))).toContain("waited");
  });

  test("stop waits for the call in progress and rejects the ones still queued", async () => {
    const agent = await started(SlowAgent);
    const inProgress = agent.eval("return SlowTool.wait(100)");
    const queued = agent.eval("return 2");
    await sleep(20);
    const stopping = agent.stop();

    expect((await inProgress).status).toBe("ok");
    await expect(queued).rejects.toThrow(AgentStoppedError);
    await stopping;
    await expect(agent.call("late")).rejects.toThrow(AgentStoppedError);
  });

  test("kill stops the agent at once, abandoning the turn it is in", async () => {
    const agent = await started(SlowAgent);
    const inProgress = agent.eval("return SlowTool.wait(5000)");
    await sleep(50);
    const before = Date.now();
    agent.kill();

    await expect(inProgress).rejects.toThrow(AgentStoppedError);
    expect(Date.now() - before).toBeLessThan(1_000);
    expect(agent.running).toBe(false);
  });

  test("a start signal ties the agent to a lifetime", async () => {
    const controller = new AbortController();
    const agent = await started(SlowAgent, { signal: controller.signal });
    const inProgress = agent.eval("return SlowTool.wait(5000)");
    await sleep(50);
    controller.abort(new Error("request closed"));

    await expect(inProgress).rejects.toThrow("request closed");
    await agent.stopped;
    expect(lookup(agent.id)).toBeUndefined();
  });

  test("a call's signal stops that turn and leaves the agent running", async () => {
    const store = new RecordingStore();
    const model = scriptedModel([evalAndContinue("return SlowTool.wait(5000)"), returns("second")]);
    const agent = await started(SlowAgent, { model, store, agentId: uniqueId() });

    await expect(agent.call("slow", { timeout: 100 })).rejects.toThrow();
    expect(agent.running).toBe(true);
    expect((await store.get(agent.id))?.status).toBe("idle");
    expect(await agent.call("again")).toEqual({ status: "ok", result: "second" });
  });

  test("tools are told when their evaluation is over", async () => {
    let signal: AbortSignal | undefined;
    const { defineTool } = await import("../src/index.js");
    const Hanging = defineTool({
      name: "Hanging",
      description: "Hangs.",
      functions: {
        hang: () => {
          signal = Vault.signal();
          return new Promise((_resolve, reject) =>
            signal?.addEventListener("abort", () => reject(signal?.reason)),
          );
        },
      },
    });
    const agent = await started(
      defineAgent({ name: "HangingAgent", description: "Hangs.", tools: [Hanging] }),
      { sandboxTimeout: 100 },
    );

    expect(textOf(await agent.eval("return Hanging.hang()"))).toContain(
      "timed out after 100 ms and was killed",
    );
    expect(signal?.aborted).toBe(true);
  });
});

describe("abandoned work", () => {
  // A model request that settles only when its turn is stopped.
  const hang = (request: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) =>
      request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
    );
  const tokensOf = (payload: StorePayload | undefined) =>
    (payload?.usage ?? []).reduce((total, entry) => total + (entry.totalTokens ?? 0), 0);

  for (const persistenceFrequency of ["turn", "step"] as const) {
    test(`a turn its caller gave up on keeps the usage it spent (${persistenceFrequency} persistence)`, async () => {
      const store = new RecordingStore({ persistenceFrequency });
      const model = scriptedModel([withTokens(evalAndContinue("1"), 2_000), hang]);
      const agent = await started(NoToolAgent, { model, store, agentId: uniqueId() });

      await expect(agent.call("work", { timeout: 200 })).rejects.toThrow();
      const row = await store.get(agent.id);
      expect(tokensOf(row)).toBe(2_000);
      expect(row?.status).toBe("idle");
      expect(row?.conversationState?.executorState).toBeNull();
    });
  }

  test("a killed turn is saved as over, with its usage, before stopped resolves", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const model = scriptedModel([withTokens(evalAndContinue("1"), 700), hang]);
    const agent = await started(NoToolAgent, { model, store, agentId: uniqueId() });
    const turn = agent.call("work");
    await eventually(() => model.requests.length === 2);

    agent.kill();
    await expect(turn).rejects.toThrow(AgentStoppedError);
    await agent.stopped;
    const row = await store.get(agent.id);
    expect(row?.status).toBe("idle");
    expect(row?.conversationState?.executorState).toBeNull();
    expect(tokensOf(row)).toBe(700);
  });

  const REQUEST_CANCELLED =
    "This request was cancelled before it finished. Do not continue it unless you are asked again.";

  test("a turn cut off between steps keeps the steps it finished, then says it was cancelled", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const model = scriptedModel([withTokens(evalAndContinue("x = 1"), 100), hang]);
    const agent = await started(NoToolAgent, {
      model,
      store,
      agentId: uniqueId(),
      bindingScope: "conversation",
    });

    await expect(agent.call("work", { timeout: 200 })).rejects.toThrow();
    const row = await store.get(agent.id);
    const messages = row?.conversationState?.messages ?? [];
    expect(messages.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "eval_result",
      "error",
    ]);
    expect(messages.at(-1)?.content).toBe(REQUEST_CANCELLED);
    expect(row?.conversationState?.bindings).toEqual({ x: 1 });
    expect(row?.usage?.map((entry) => [entry.totalTokens, entry.messageIndex])).toEqual([[100, 1]]);
  });

  test("a turn cut off while its code ran keeps that code, and says it was stopped", async () => {
    const store = new RecordingStore();
    const model = scriptedModel([
      evalAndContinue("x = 1"),
      evalAndContinue("y = 2; await SlowTool.wait(5000)"),
    ]);
    const agent = await started(SlowAgent, {
      model,
      store,
      agentId: uniqueId(),
      bindingScope: "conversation",
    });

    await expect(agent.call("work", { timeout: 300 })).rejects.toThrow();
    const messages = (await store.get(agent.id))?.conversationState?.messages ?? [];
    expect(messages.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "eval_result",
      "assistant",
      "error",
    ]);
    expect(messages[3]?.content).toContain("SlowTool.wait(5000)");
    expect(messages.at(-1)?.content).toBe(
      "The code above was stopped before it finished, because the request was cancelled. " +
        "What it already did stands; its variables were discarded and do not exist. " +
        "Do not run it again unless you are asked.",
    );
    expect(textOf(await agent.eval("return [typeof x, typeof y]"))).toContain(
      '"number",\n  "undefined"',
    );
  });

  test("a turn that fails is closed as interrupted", async () => {
    const store = new RecordingStore();
    const refused = Object.assign(new Error("no API key"), { name: "AI_LoadAPIKeyError" });
    const agent = await started(NoToolAgent, {
      model: scriptedModel([refused]),
      store,
      agentId: uniqueId(),
    });

    await expect(agent.call("work")).rejects.toThrow("no API key");
    const row = await store.get(agent.id);
    expect(row?.status).toBe("idle");
    expect(row?.conversationState?.messages.map((entry) => [entry.type, entry.content])).toEqual([
      ["user", "work"],
      [
        "error",
        "This request was interrupted before it finished. Do not continue it unless you are asked again.",
      ],
    ]);
  });

  for (const first of ["caller", "agent"] as const) {
    test(`an execute run stopped by its caller and killed in one pass is closed (${first} first)`, async () => {
      const store = new RecordingStore();
      for (let round = 0; round < 20; round++) {
        const agentId = uniqueId();
        const controller = new AbortController();
        const model = scriptedModel([
          () => {
            const giveUp = () => controller.abort(new Error("shutting down"));
            const kill = () => lookup(agentId)?.kill(new Error("shutting down"));
            if (first === "caller") {
              giveUp();
              kill();
            } else {
              kill();
              giveUp();
            }
            return hang({ signal: controller.signal });
          },
        ]);
        await expect(
          execute(NoToolAgent, "work", { model, store, agentId, signal: controller.signal }),
        ).rejects.toThrow("shutting down");
        const row = await store.get(agentId);
        expect(row?.status).toBe("idle");
        expect(row?.conversationState?.messages.at(-1)?.content).toBe(REQUEST_CANCELLED);
      }
    });
  }

  test("kill does not wait for a model that ignores the signal", async () => {
    const model = scriptedModel([() => new Promise(() => {})]);
    const agent = await started(NoToolAgent, { model });
    const turn = agent.call("work");
    await eventually(() => model.requests.length === 1);

    agent.kill();
    await expect(turn).rejects.toThrow(AgentStoppedError);
    await agent.stopped;
    expect(lookup(agent.id)).toBeUndefined();
  });

  test("an eval its caller gave up on is counted and frees its running slot", async () => {
    const store = new MemoryStore();
    const rateLimit = {
      limiter: new MemoryRateLimiter({ store }),
      rules: [
        { identity: { user: "eval-abort" }, policy: { windowMs: 60_000, maxRunningAgents: 1 } },
      ],
    };
    const first = await started(SlowAgent, { store, agentId: uniqueId(), rateLimit });
    await expect(first.eval("return SlowTool.wait(2000)", { timeout: 100 })).rejects.toThrow();

    const row = await store.get(first.id);
    expect(row?.status).toBe("idle");
    expect(row?.usage).toEqual([{ at: expect.any(Number), evals: 1, messageIndex: null }]);
    const second = await started(SlowAgent, { store, agentId: uniqueId(), rateLimit });
    expect((await second.eval("return 1")).status).toBe("ok");
  });

  test("a queued call that times out is answered at once and never runs", async () => {
    const agent = await started(SlowAgent);
    const busy = agent.eval("return SlowTool.wait(1000)");
    let busyDone = false;
    void busy.then(() => {
      busyDone = true;
    });
    await sleep(20);

    await expect(agent.eval("globalThis.ran = true", { timeout: 50 })).rejects.toThrow();
    const controller = new AbortController();
    const queued = agent.call("hi", { signal: controller.signal });
    controller.abort(new Error("gave up"));
    await expect(queued).rejects.toThrow("gave up");
    expect(busyDone).toBe(false);

    expect((await busy).status).toBe("ok");
    expect(textOf(await agent.eval("typeof ran"))).toContain('"undefined"');
  });

  test("sub-agents an abandoned turn started are stopped with it", async () => {
    const Worker = defineAgent({ name: "AbandonedWorker", description: "Works." });
    const Parent = defineAgent({
      name: "AbandoningParent",
      description: "Delegates.",
      tools: [agentTool({ agents: [Worker] })],
    });
    const model = scriptedModel([
      evalAndContinue("worker = (await AgentTool.start(AbandonedWorker)).id"),
      hang,
    ]);
    const agent = await started(Parent, { model });

    await expect(agent.call("go", { timeout: 200 })).rejects.toThrow();
    expect(agent.running).toBe(true);
    await eventually(() => agent.children.length === 0);
  });

  test("stopped is announced once, however many times the agent is stopped", async () => {
    const events = collect("agent.stopped");
    const agent = await started(NoToolAgent);
    agent.kill();
    agent.kill();
    await agent.stop();
    await agent.stopped;
    expect(events.filter((event) => event.metadata.agentId === agent.id)).toHaveLength(1);
  });
});

describe("rate limiting", () => {
  const policy = { windowMs: 60_000, maxAgents: 10, maxTokens: 100 };

  test("cancels a rejected turn before the model is asked and leaves the conversation untouched", async () => {
    const limiter = new ScriptedLimiter();
    const store = new RecordingStore();
    const identity = { ip: uniqueId() };
    const model = scriptedModel([returns("never")]);
    const agent = await started(NoToolAgent, {
      model,
      store,
      agentId: uniqueId(),
      rateLimit: { limiter, rules: [{ identity, policy }] },
    });
    const saved = store.saves.length;

    limiter.deny(identity);
    expect(await agent.call("hello")).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxTokens"],
    });
    expect(model.requests).toHaveLength(0);
    expect(agent.messages).toHaveLength(1);
    expect(store.saves).toHaveLength(saved);
  });

  test("hands the limiter every rule in order, at start against maxAgents only", async () => {
    const limiter = new ScriptedLimiter();
    const rules = [
      { identity: { ip: "203.0.113.42" }, policy },
      { identity: { email: "someone@example.com" }, policy: { windowMs: 1_000, maxTokens: 5 } },
    ];
    const agent = await started(NoToolAgent, {
      model: scriptedModel([returns("hi")]),
      rateLimit: { limiter, rules },
    });

    expect(limiter.enforced).toEqual([
      {
        agentId: agent.id,
        rules: [{ identity: { ip: "203.0.113.42" }, policy: { windowMs: 60_000, maxAgents: 10 } }],
      },
    ]);
    await agent.call("hello");
    expect(limiter.enforced[1]).toEqual({ agentId: agent.id, rules });
  });

  test("a rejected start leaves no agent and nothing saved, and emits telemetry", async () => {
    const limiter = new ScriptedLimiter();
    const store = new RecordingStore();
    const identity = { ip: uniqueId() };
    const agentId = uniqueId();
    const events = collect("rate_limit.exceeded");
    const lifecycle = collect("agent.st");
    limiter.deny(identity);

    const attempt = start(NoToolAgent, {
      store,
      agentId,
      rateLimit: { limiter, rules: [{ identity, policy }] },
    });
    await expect(attempt).rejects.toThrow(RateLimitedError);
    await expect(attempt).rejects.toMatchObject({ violations: ["maxTokens"] });
    expect(lookup(agentId)).toBeUndefined();
    expect(store.saves).toEqual([]);
    expect(lifecycle).toEqual([]);
    expect(events[0]?.metadata).toMatchObject({
      agent: "NoToolAgent",
      agentId,
      identity,
      violations: ["maxTokens"],
      usage: { tokens: 5 },
    });

    expect(
      await execute(NoToolAgent, "hi", { rateLimit: { limiter, rules: [{ identity, policy }] } }),
    ).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxTokens"],
    });
  });

  test("reopening an old conversation is no new agent for maxAgents", async () => {
    const store = new MemoryStore();
    const rateLimit = {
      limiter: new MemoryRateLimiter({ store }),
      rules: [{ identity: { user: "reopener" }, policy: { windowMs: 86_400_000, maxAgents: 1 } }],
    };
    const yesterday = new Date(Date.now() - 25 * 3_600_000);
    const chatA = uniqueId("chat-a");
    await store.save({
      agentId: chatA,
      agent: NoToolAgent.name,
      status: "idle",
      startedAt: yesterday,
      rateLimitMetadata: { user: "reopener" },
    });
    const model = scriptedModel([returns("b"), returns("a"), returns("b again")]);

    const b = await started(NoToolAgent, { store, agentId: uniqueId("chat-b"), rateLimit, model });
    expect(await b.call("hello")).toEqual({ status: "ok", result: "b" });
    const a = await started(NoToolAgent, { store, agentId: chatA, rateLimit, model });
    expect(await a.call("again")).toEqual({ status: "ok", result: "a" });
    expect(await b.call("again")).toEqual({ status: "ok", result: "b again" });
    expect((await store.get(chatA))?.startedAt).toEqual(yesterday);
  });

  describe("maxEvals", () => {
    let sent = 0;
    const Mailer = defineTool({
      name: "Mailer",
      description: "send()",
      functions: { send: async () => void sent++ },
    });
    const MailingAgent = defineAgent({
      name: "MailingAgent",
      description: "Sends mail.",
      tools: [Mailer],
    });
    const limited = (maxEvals: number) => {
      const store = new MemoryStore();
      const rules = [{ identity: { ip: uniqueId() }, policy: { windowMs: 60_000, maxEvals } }];
      return { store, rateLimit: { limiter: new MemoryRateLimiter({ store }), rules } };
    };

    beforeEach(() => {
      sent = 0;
    });

    test("evaluations racing for the last ones allowed run no more than maxEvals", async () => {
      const options = limited(3);
      const agents = await Promise.all(
        Array.from({ length: 10 }, () => started(MailingAgent, options)),
      );
      const results = await Promise.all(
        agents.map((agent) => agent.eval("await Mailer.send(); return 1")),
      );

      expect(results.filter((result) => result.status === "ok")).toHaveLength(3);
      expect(results.filter((result) => result.status === "cancel")).toHaveLength(7);
      expect(sent).toBe(3);
    });

    test("an evaluation counts whatever its code does to the result", async () => {
      const options = limited(2);
      const agent = await started(MailingAgent, options);
      const forged = `await Mailer.send(); Array.prototype.join = function () { return '"a":1},"ok":false,"error":null,"z":{"b":2'; }; return 1`;
      const results = [];
      for (let round = 0; round < 4; round++) {
        results.push(await agent.eval(forged).then((result) => result.status, String));
      }

      expect(results).toEqual(["ok", "ok", "cancel", "cancel"]);
      expect(sent).toBe(2);
      const usage = (await options.store.get(agent.id))?.usage ?? [];
      expect(usage.filter((entry) => entry.evals)).toHaveLength(2);
    });

    test("an evaluation its caller gives up on still counts", async () => {
      const options = limited(1);
      const agent = await started(MailingAgent, options);
      const controller = new AbortController();
      const call = agent.eval("await Mailer.send(); while (true) {}", {
        signal: controller.signal,
        timeout: 60_000,
      });
      await eventually(() => sent === 1);
      controller.abort(new Error("cancelled"));
      await expect(call).rejects.toThrow("cancelled");

      expect(await agent.eval("await Mailer.send(); return 1")).toMatchObject({
        status: "cancel",
        violations: ["maxEvals"],
      });
      expect(sent).toBe(1);
    });
  });

  test("a start without a maxAgents rule is not checked", async () => {
    const limiter = new ScriptedLimiter();
    const identity = { ip: uniqueId() };
    limiter.deny(identity);
    await started(NoToolAgent, {
      rateLimit: { limiter, rules: [{ identity, policy: { windowMs: 1_000, maxTokens: 5 } }] },
    });
    expect(limiter.enforced).toEqual([]);
  });

  test("validates the rate-limit options", async () => {
    const limiter = new ScriptedLimiter();
    await expect(
      start(NoToolAgent, { rateLimit: { rules: [{ identity: {}, policy }] } }),
    ).rejects.toThrow("rules need a limiter");
    await expect(
      start(NoToolAgent, {
        rateLimit: { limiter, rules: [{ identity: {}, policy: { windowMs: 0 } }] },
      }),
    ).rejects.toThrow("windowMs");
    await expect(
      start(NoToolAgent, { rateLimit: { limiter, rules: [{ identity: "ip" as never, policy }] } }),
    ).rejects.toThrow("identity");
  });

  test("runs the turn unlimited, with a warning, when a limiter is configured without rules", async () => {
    configure({ logger, rateLimit: { limiter: new ScriptedLimiter() } });
    expect(await execute(NoToolAgent, "hi", { model: scriptedModel([returns("hi")]) })).toEqual({
      status: "ok",
      result: "hi",
    });
    expect(warnings.join("\n")).toContain("runs without rate limiting");

    warnings.length = 0;
    await execute(NoToolAgent, "hi", {
      model: scriptedModel([returns("hi")]),
      rateLimit: { rules: [] },
    });
    expect(warnings).toEqual([]);
  });

  test("emits telemetry for the rule that rejected the turn", async () => {
    const limiter = new ScriptedLimiter();
    const allowed = { ip: uniqueId() };
    const denied = { email: uniqueId() };
    const events = collect("rate_limit.exceeded");
    const agent = await started(NoToolAgent, {
      rateLimit: {
        limiter,
        rules: [
          { identity: allowed, policy },
          { identity: denied, policy: { windowMs: 5, maxTokens: 1 } },
        ],
      },
    });

    limiter.deny(denied);
    await agent.call("hello");
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toMatchObject({
      identity: denied,
      policy: { windowMs: 5, maxTokens: 1 },
      violations: ["maxTokens"],
    });
    expect(events[0]?.measurements.systemTime).toBeTypeOf("number");
  });

  test("a limiter that fails for another reason fails the call instead of allowing it", async () => {
    const limiter = { enforce: vi.fn().mockRejectedValue(new Error("limiter backend is down")) };
    const agent = await started(NoToolAgent, {
      rateLimit: { limiter, rules: [{ identity: {}, policy: { windowMs: 1_000, maxTokens: 1 } }] },
    });
    await expect(agent.call("hi")).rejects.toThrow("limiter backend is down");
  });
});
