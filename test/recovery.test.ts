import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  AgentStoppedError,
  ClaimedElsewhereError,
  configure,
  defineAgent,
  execute,
  lookup,
  MemoryRateLimiter,
  MemoryStore,
  type Message,
  type RunningAgent,
  recover,
  recoverInterrupted,
  resume,
  type StorePayload,
  start,
  Vault,
} from "../src/index.js";
import { liveAgent } from "../src/registry.js";
import {
  evalAndComplete,
  evalAndContinue,
  returns,
  type ScriptedModel,
  scriptedModel,
} from "./support/scripted-model.js";
import {
  ClaimingStore,
  eventually,
  RecordingStore,
  ScriptedLimiter,
  sleep,
  uniqueId,
} from "./support/stores.js";
import { MathTool, SlowTool } from "./support/tools.js";

// The model an agent definition runs on is fixed when it is defined, and a
// resumed conversation finds its agent by name: tests swap the script here.
let script: ScriptedModel = scriptedModel([]);
const RecoverableAgent = defineAgent({
  name: "RecoverableAgent",
  description: "Can be interrupted.",
  tools: [MathTool],
  model: (request) => script(request),
});
const SlowRecoverableAgent = defineAgent({
  name: "SlowRecoverableAgent",
  description: "Waits.",
  tools: [SlowTool],
  model: (request) => script(request),
});
const OtherRecoverableAgent = defineAgent({
  name: "OtherRecoverableAgent",
  description: "Another.",
  model: (request) => script(request),
});

const at = 1_700_000_000_000;
const user = (content: string): Message => ({ role: "user", type: "user", content, at });
const assistant = (action: unknown): Message => ({
  role: "assistant",
  type: "assistant",
  content: JSON.stringify(action),
  at,
});
const evalResult = (content: string): Message => ({
  role: "user",
  type: "eval_result",
  content,
  at,
});

const warnings: string[] = [];
const infos: string[] = [];
const running: RunningAgent[] = [];

beforeEach(() => {
  warnings.length = 0;
  infos.length = 0;
  configure({
    logger: {
      info: (text) => void infos.push(text),
      warn: (text) => void warnings.push(text),
      error: (text) => void warnings.push(text),
    },
  });
});
afterEach(() => {
  for (const agent of running.splice(0)) agent.kill();
  configure({});
});

async function interrupted(
  store: RecordingStore,
  overrides: Partial<StorePayload> = {},
): Promise<string> {
  const agentId = uniqueId("interrupted");
  await store.save({
    agentId,
    agent: "RecoverableAgent",
    status: "running",
    startedAt: new Date(),
    usage: [],
    conversationState: {
      messages: [
        user("compute"),
        assistant(evalAndContinue("x = 10")),
        evalResult("Code executed successfully."),
      ],
      bindings: { x: 10 },
      baseBindings: undefined,
      executorState: { phase: "awaiting_llm", iteration: 1, retries: 0 },
    },
    ...overrides,
  });
  store.saves.length = 0;
  return agentId;
}

describe("resume", () => {
  test("does not run again a call its caller gave up on", async () => {
    const store = new RecordingStore();
    script = scriptedModel([
      (request: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
        ),
    ]);
    const agent = await start(RecoverableAgent, { store, agentId: uniqueId() });
    await expect(agent.call("email the board", { timeout: 100 })).rejects.toThrow();
    await agent.stop();
    expect((await store.get(agent.id))?.status).toBe("idle");

    script = scriptedModel([]);
    const resumed = (await resume(agent.id, { store })) as RunningAgent;
    running.push(resumed);
    await sleep(50);
    expect(script.requests).toHaveLength(0);
  });

  test("the next turn after a cancelled one reads that it was cancelled", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    script = scriptedModel([
      evalAndContinue("x = 1"),
      (request: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
        ),
    ]);
    const agent = await start(RecoverableAgent, { store, agentId: uniqueId() });
    await expect(agent.call("email the board", { timeout: 200 })).rejects.toThrow();
    await agent.stop();

    script = scriptedModel([returns("done")]);
    const resumed = (await resume(agent.id, { store })) as RunningAgent;
    running.push(resumed);
    expect(await resumed.call("what is new?")).toEqual({ status: "ok", result: "done" });
    expect(script.requests).toHaveLength(1);
    expect(
      script.requests[0]?.messages.slice(1).map((entry) => [entry.type, entry.content]),
    ).toEqual([
      ["user", "email the board"],
      ["assistant", expect.stringContaining("x = 1")],
      ["eval_result", expect.stringContaining("Code executed successfully")],
      [
        "error",
        "This request was cancelled before it finished. Do not continue it unless you are asked again.",
      ],
      ["user", "what is new?"],
    ]);
  });

  test("an evaluation that marks a cancelled turn's row running leaves nothing to recover", async () => {
    const store = new MemoryStore();
    const rateLimit = {
      limiter: new MemoryRateLimiter({ store }),
      rules: [{ identity: { user: "ada" }, policy: { windowMs: 60_000, maxRunningAgents: 1 } }],
    };
    script = scriptedModel([
      (request: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
        ),
    ]);
    const agent = await start(SlowRecoverableAgent, { store, agentId: uniqueId(), rateLimit });
    running.push(agent as RunningAgent);
    await expect(agent.call("email the board", { timeout: 100 })).rejects.toThrow();

    const evaluating = agent.eval("return SlowTool.wait(200)");
    await eventually(async () => (await store.get(agent.id))?.status === "running");
    // The process dies here: another one boots on what the store holds. A
    // copy under another id, since this process still runs the agent.
    const afterCrash = new MemoryStore();
    const row = (await store.get(agent.id)) as StorePayload;
    await afterCrash.save({ ...row, agentId: uniqueId("after-crash") });
    script = scriptedModel([]);
    expect(await recoverInterrupted({ stores: [afterCrash], scanLimit: 10 })).toEqual([]);
    expect(script.requests).toHaveLength(0);
    expect((await evaluating).status).toBe("ok");
  });

  test("returns the live agent while one owns the id", async () => {
    const store = new RecordingStore();
    const agent = await start(RecoverableAgent, { store, agentId: uniqueId() });
    running.push(agent as RunningAgent);
    expect(await resume(agent.id, { store })).toBe(agent);
  });

  test("restarts a stopped conversation from what the store holds", async () => {
    const store = new RecordingStore();
    script = scriptedModel([returns("one"), returns("two")]);
    const first = await start(RecoverableAgent, { store, agentId: uniqueId() });
    await first.call("first");
    await first.stop();

    const resumed = (await resume(first.id, { store })) as RunningAgent;
    running.push(resumed);
    expect(resumed.agent).toBe(RecoverableAgent);
    expect(resumed.messages.map((entry) => entry.type)).toEqual(["system", "user", "assistant"]);
    expect(script.requests).toHaveLength(1);
    expect(await resumed.call("second")).toEqual({ status: "ok", result: "two" });
  });

  test("an awaiting-model checkpoint resumes with one request and finishes idle", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    script = scriptedModel([evalAndComplete("return x * 2")]);

    const resumed = (await resume(agentId, { store })) as RunningAgent;
    running.push(resumed);
    await eventually(
      async () => (await store.get(agentId))?.conversationState?.executorState === null,
    );

    expect((await store.get(agentId))?.status).toBe("idle");
    expect(script.requests).toHaveLength(1);
    expect(script.requests[0]?.messages.map((entry) => entry.type)).toEqual([
      "system",
      "user",
      "assistant",
      "eval_result",
    ]);
    const stored = await store.get(agentId);
    expect(stored?.conversationState?.executorState).toBeNull();
    expect(stored?.conversationState?.messages.at(-1)?.content).toContain("20");
    expect(resumed.running).toBe(true);
  });

  test("a completing checkpoint resumes without a request and finishes idle", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, {
      conversationState: {
        messages: [
          user("compute"),
          assistant(evalAndComplete("return 1")),
          evalResult("Code executed successfully."),
        ],
        bindings: undefined,
        executorState: { phase: "completing", iteration: 0, retries: 0 },
      },
    });
    script = scriptedModel([]);

    running.push((await resume(agentId, { store })) as RunningAgent);
    await eventually(async () => (await store.get(agentId))?.status === "idle");
    expect(script.requests).toHaveLength(0);
    expect((await store.get(agentId))?.conversationState?.executorState).toBeNull();
  });

  test("a prompt with nothing after it is answered", async () => {
    const store = new RecordingStore();
    const agentId = await interrupted(store, {
      conversationState: { messages: [user("hello?")], bindings: undefined, executorState: null },
    });
    script = scriptedModel([returns("hi")]);

    running.push((await resume(agentId, { store })) as RunningAgent);
    await eventually(async () => (await store.get(agentId))?.status === "idle");
    expect(script.told).toEqual(["hello?"]);
  });

  test("a conversation an outside model drove resumes and recovers without a request", async () => {
    const store = new RecordingStore();
    script = scriptedModel([]);
    const first = await start(RecoverableAgent, { store, agentId: uniqueId() });
    await first.eval("x = 1");
    await first.stop();
    await store.save({ agentId: first.id, status: "running" });

    expect(await recover(first.id, { store })).toBe("not_recoverable");
    const resumed = (await resume(first.id, { store })) as RunningAgent;
    running.push(resumed);
    await sleep(30);
    expect(script.requests).toHaveLength(0);
  });

  test("returns undefined without a stored conversation of a defined agent", async () => {
    const store = new RecordingStore();
    expect(await resume("missing-chat", { store })).toBeUndefined();

    await store.save({ agentId: "orphan", agent: "AgentThatWasNeverDefined", status: "idle" });
    expect(await resume("orphan", { store })).toBeUndefined();
    expect(warnings).toEqual([
      'The conversation stored under "orphan" names the agent "AgentThatWasNeverDefined", ' +
        "which no module imported so far defines",
    ]);
    await store.save({ agentId: "anonymous", status: "idle" });
    expect(await resume("anonymous", { store })).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test("resume and recover name themselves when no store is available, and check the id", async () => {
    await expect(resume("some-id")).rejects.toThrow("resume requires a store");
    await expect(recover("some-id")).rejects.toThrow("recover requires a store");
    const store = new RecordingStore();
    await expect(resume(7 as never, { store })).rejects.toThrow(/agentId must be/);
    await expect(recover(7 as never, { store })).rejects.toThrow(/agentId must be/);
  });

  test("a resumed run is not checked against the rate limit, its later turns are", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    const limiter = new ScriptedLimiter();
    const rules = [
      { identity: { ip: "203.0.113.42" }, policy: { windowMs: 1_000, maxAgents: 1, maxTokens: 5 } },
    ];
    script = scriptedModel([returns("finished"), returns("next")]);

    const resumed = (await resume(agentId, {
      store,
      rateLimit: { limiter, rules },
    })) as RunningAgent;
    running.push(resumed);
    await eventually(async () => (await store.get(agentId))?.status === "idle");
    expect(limiter.enforced).toEqual([]);

    await resumed.call("next");
    expect(limiter.enforced).toEqual([{ agentId, rules }]);
  });
});

describe("recover", () => {
  test("completes an interrupted run and stops its agent", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    script = scriptedModel([evalAndComplete("return x * 2")]);

    expect(await recover(agentId, { store })).toBe("recovered");
    expect(lookup(agentId)).toBeUndefined();
    const stored = await store.get(agentId);
    expect(stored?.status).toBe("idle");
    expect(stored?.conversationState?.messages.at(-1)?.content).toContain("20");
    expect(warnings).toEqual([]);
  });

  test("finishes the turn with the variables its checkpoint saved, then goes back to the ones before it", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, {
      conversationState: {
        messages: [user("compute"), assistant(evalAndContinue("y = 5")), evalResult("ok")],
        bindings: { x: 1, y: 5 },
        baseBindings: { x: 1 },
        executorState: { phase: "awaiting_llm", iteration: 1, retries: 0 },
      },
    });
    script = scriptedModel([evalAndComplete("return x + y")]);

    expect(await recover(agentId, { store })).toBe("recovered");
    const stored = await store.get(agentId);
    expect(stored?.conversationState?.messages.at(-1)?.content).toContain("6");
    expect(stored?.conversationState?.bindings).toEqual({ x: 1 });
  });

  test("a normal start over a checkpoint abandons the turn and keeps what it would have gone back to", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, {
      conversationState: {
        messages: [user("compute"), assistant(evalAndContinue("y = 5")), evalResult("ok")],
        bindings: { x: 1, y: 5 },
        baseBindings: { x: 1 },
        executorState: { phase: "awaiting_llm", iteration: 1, retries: 0 },
      },
    });
    script = scriptedModel([]);

    const agent = await start(RecoverableAgent, { store, agentId });
    running.push(agent as RunningAgent);
    expect(await agent.eval("return [x, typeof y]")).toMatchObject({
      text: expect.stringContaining('"undefined"'),
    });
    expect(script.requests).toHaveLength(0);
  });

  test("a normal start over a crashed run ends that turn, so nothing finishes it later", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    script = scriptedModel([]);

    const agent = await start(RecoverableAgent, { store, agentId });
    running.push(agent as RunningAgent);
    const row = await store.get(agentId);
    expect(row?.status).toBe("idle");
    expect(row?.conversationState?.executorState).toBeNull();
    expect(row?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "eval_result",
      "error",
    ]);
    expect(row?.conversationState?.messages.at(-1)?.content).toBe(
      "This request was interrupted before it finished. Do not continue it unless you are asked again.",
    );
    await agent.stop();

    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([]);
    expect(script.requests).toHaveLength(0);
  });

  test("a run that was killed, or whose start signal aborted, is not finished at the next boot", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const hang = (request: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
      );
    script = scriptedModel([evalAndContinue("x = 1"), hang, hang]);

    const killed = await start(RecoverableAgent, { store, agentId: uniqueId() });
    const turn = killed.call("deploy");
    await eventually(() => script.requests.length === 2);
    killed.kill();
    await turn.catch(() => {});
    await killed.stopped;

    const controller = new AbortController();
    const pending = execute(RecoverableAgent, "email the board", {
      store,
      agentId: uniqueId(),
      signal: controller.signal,
    });
    await eventually(() => script.requests.length === 3);
    controller.abort(new Error("client disconnected"));
    await expect(pending).rejects.toThrow("client disconnected");

    script = scriptedModel([]);
    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([]);
    expect(script.requests).toHaveLength(0);
  });

  test("says already_running while a live agent owns the id", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    const agent = await start(RecoverableAgent, { store, agentId });
    running.push(agent as RunningAgent);
    await store.save({ agentId, status: "running" });

    expect(await recover(agentId, { store })).toBe("already_running");
    expect(agent.running).toBe(true);
  });

  test("refuses anything but an interrupted run of a root agent", async () => {
    const store = new RecordingStore();
    expect(await recover("missing", { store })).toBe("not_recoverable");
    expect(await recover(await interrupted(store, { status: "idle" }), { store })).toBe(
      "not_recoverable",
    );
    expect(await recover(await interrupted(store, { parentAgentId: "parent-1" }), { store })).toBe(
      "not_recoverable",
    );
    expect(await recover(await interrupted(store, { agent: "NeverDefinedAgent" }), { store })).toBe(
      "not_recoverable",
    );

    const finished = await interrupted(store, {
      conversationState: {
        messages: [user("hi"), assistant(returns("hello"))],
        bindings: undefined,
        executorState: null,
      },
    });
    expect(await recover(finished, { store })).toBe("not_recoverable");
  });

  test("a failure of the recovered turn is thrown, and the agent is stopped", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    script = scriptedModel([
      () => {
        store.failing = true;
        return evalAndContinue("return 1");
      },
    ]);

    await expect(recover(agentId, { store })).rejects.toThrow("store is down");
    expect(lookup(agentId)).toBeUndefined();
  });
});

describe("recoverInterrupted", () => {
  test("recovers interrupted root runs and skips idle ones, children and interrupted evals", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const root = await interrupted(store);
    const idle = await interrupted(store, { status: "idle" });
    const child = await interrupted(store, { parentAgentId: root });
    const outsideDriven = await interrupted(store, {
      conversationState: {
        messages: [assistant(evalAndContinue("x = 1")), evalResult("ok")],
        bindings: { x: 1 },
        executorState: null,
      },
    });
    void OtherRecoverableAgent;
    script = scriptedModel([returns("finished")]);

    expect(await recoverInterrupted({ stores: [store], scanLimit: 100 })).toEqual([root]);
    expect(script.requests).toHaveLength(1);
    expect((await store.get(root))?.status).toBe("idle");
    expect((await store.get(idle))?.conversationState?.executorState).not.toBeNull();
    expect((await store.get(child))?.status).toBe("running");
    expect((await store.get(outsideDriven))?.status).toBe("running");
  });

  test("an interrupted run of an agent no module defines is skipped with a warning", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, { agent: "AgentThatWasNeverDefined" });

    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([]);
    expect(warnings).toEqual([
      `The conversation stored under ${JSON.stringify(agentId)} names the agent ` +
        '"AgentThatWasNeverDefined", which no module imported so far defines',
    ]);
    expect((await store.get(agentId))?.status).toBe("running");
  });

  test("each recovered agent starts with the options its saved row maps to", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, { rateLimitMetadata: { user: "ada" } });
    let actingFor: unknown;
    script = Object.assign(
      async () => {
        actingFor = Vault.get("currentUser");
        return { object: returns("finished") };
      },
      { requests: [], told: [] },
    ) as unknown as ScriptedModel;

    const seen: unknown[] = [];
    const recovered = await recoverInterrupted({
      stores: [store],
      scanLimit: 10,
      startOptions: (stored) => {
        seen.push(stored.agentId);
        return { vault: { currentUser: stored.rateLimitMetadata?.user } };
      },
    });
    expect(recovered).toEqual([agentId]);
    expect(seen).toEqual([agentId]);
    expect(actingFor).toBe("ada");
  });

  test("one recovery that fails is logged, and the others are still recovered", async () => {
    class FlakyStore extends RecordingStore {
      broken = "";
      override async save(payload: StorePayload): Promise<void> {
        if (payload.agentId === this.broken && payload.agent) throw new Error("connection reset");
        await super.save(payload);
      }
    }
    const store = new FlakyStore({ persistenceFrequency: "step" });
    const ids = [await interrupted(store), await interrupted(store), await interrupted(store)];
    store.broken = ids[1] as string;
    script = scriptedModel([returns("one"), returns("two")]);

    const recovered = await recoverInterrupted({ stores: [store], scanLimit: 10, concurrency: 1 });
    expect(recovered.sort()).toEqual([ids[0], ids[2]].sort());
    expect(warnings).toEqual([expect.stringContaining(`Recovering the agent ${ids[1]} failed`)]);
  });

  test("a turn another process holds is left to it, and a start under its id fails", async () => {
    const store = new ClaimingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    store.heldElsewhere.add(agentId);
    script = scriptedModel([]);

    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([]);
    expect(await recover(agentId, { store })).toBe("already_running");
    expect(infos).toContainEqual(expect.stringContaining(`Recovery skips the agent ${agentId}`));
    await expect(resume(agentId, { store })).rejects.toBeInstanceOf(ClaimedElsewhereError);
    await expect(start(RecoverableAgent, { store, agentId })).rejects.toThrow(
      "another process is running a turn of this conversation",
    );
    expect(lookup(agentId)).toBeUndefined();
    expect(script.requests).toHaveLength(0);
    expect(store.saves).toEqual([]);
    expect((await store.get(agentId))?.status).toBe("running");

    store.heldElsewhere.clear();
    script = scriptedModel([returns("finished")]);
    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([agentId]);
    expect(store.held).toEqual(new Map());
  });

  test("a start claims the id while it reads and saves the row, and a turn while it runs", async () => {
    const store = new ClaimingStore();
    let held: number | undefined;
    script = scriptedModel([
      () => {
        held = store.held.get(agentId);
        return returns("hi");
      },
    ]);
    const agentId = uniqueId();
    const agent = await start(RecoverableAgent, { store, agentId });
    running.push(agent as RunningAgent);
    expect(store.claims).toEqual([agentId]);
    expect(store.held).toEqual(new Map());

    await agent.call("hello");
    expect(held).toBe(1);
    await agent.eval("return 1");
    expect(store.claims).toEqual([agentId, agentId]);
    expect(store.held).toEqual(new Map());

    store.heldElsewhere.add(agentId);
    store.saves.length = 0;
    await expect(agent.call("again")).rejects.toBeInstanceOf(ClaimedElsewhereError);
    expect(agent.messages.map((entry) => entry.content)).not.toContain("again");
    expect(store.saves).toEqual([]);
    expect(await agent.eval("return 2")).toMatchObject({ status: "ok" });
  });

  test("a start that fails after its claim leaves the row as it found it", async () => {
    class FlakyStore extends ClaimingStore {
      failOnce = new Set<string>();
      override async save(payload: StorePayload): Promise<void> {
        if (this.failOnce.delete(payload.agentId) && payload.agent) {
          throw new Error("connection reset");
        }
        await super.save(payload);
      }
    }
    const store = new FlakyStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store, {
      conversationState: { messages: [user("hi")], bindings: undefined, executorState: null },
    });
    store.failOnce.add(agentId);
    script = scriptedModel([returns("hello")]);

    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("connection reset")]);
    const row = await store.get(agentId);
    expect(row?.status).toBe("running");
    expect(row?.conversationState?.messages.at(-1)?.type).toBe("user");
    expect(store.held).toEqual(new Map());

    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([agentId]);
    expect(script.told).toEqual(["hi"]);
  });

  test("a start under an id a recovery is finishing waits for it, with options of its own", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    const limiter = new ScriptedLimiter();
    const rules = [{ identity: { user: "ada" }, policy: { windowMs: 60_000, maxTokens: 10 } }];
    let release = () => {};
    script = scriptedModel([
      () => new Promise((resolve) => (release = () => resolve(returns("finished")))),
      returns("hello again"),
    ]);

    const recovering = recover(agentId, { store });
    await eventually(() => script.requests.length === 1);
    expect(lookup(agentId)).toBeUndefined();
    let resumedAt = 0;
    const resuming = resume(agentId, { store, rateLimit: { limiter, rules } }).then((agent) => {
      resumedAt = script.requests.length;
      return agent as RunningAgent;
    });
    await sleep(20);
    expect(resumedAt).toBe(0);
    release();

    expect(await recovering).toBe("recovered");
    const resumed = await resuming;
    running.push(resumed);
    expect(resumed.recovering).toBe(false);
    expect(await resumed.call("are you there?")).toEqual({ status: "ok", result: "hello again" });
    expect(limiter.enforced).toEqual([{ agentId, rules }]);
    expect(script.told).toEqual(["Code executed successfully.", "are you there?"]);
  });

  test("a start that waits for a recovery gives up when its signal aborts", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    let release = () => {};
    script = scriptedModel([
      () => new Promise((resolve) => (release = () => resolve(returns("finished")))),
    ]);

    const recovering = recover(agentId, { store });
    await eventually(() => script.requests.length === 1);
    const controller = new AbortController();
    const starting = start(RecoverableAgent, { store, agentId, signal: controller.signal });
    await sleep(20);
    controller.abort(new Error("the request ended"));

    await expect(starting).rejects.toThrow("the request ended");
    expect(liveAgent(agentId)?.recovering).toBe(true);
    release();
    expect(await recovering).toBe("recovered");
  });

  test("giving up on a recovery stops its agent and leaves the turn to a later one", async () => {
    const store = new ClaimingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    script = scriptedModel([
      (request: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
        ),
    ]);
    const controller = new AbortController();
    const recovering = recover(agentId, { store, signal: controller.signal });
    await eventually(() => script.requests.length === 1);
    controller.abort(new Error("shutting down"));

    await expect(recovering).rejects.toThrow("shutting down");
    expect(liveAgent(agentId)).toBeUndefined();
    expect(store.held).toEqual(new Map());
    expect((await store.get(agentId))?.status).toBe("running");

    script = scriptedModel([returns("finished")]);
    expect(await recoverInterrupted({ stores: [store], scanLimit: 10 })).toEqual([agentId]);
  });

  test("the agent of a recovery refuses calls", async () => {
    const store = new RecordingStore({ persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    let release = () => {};
    script = scriptedModel([
      () => new Promise((resolve) => (release = () => resolve(returns("finished")))),
    ]);

    const recovering = recover(agentId, { store });
    await eventually(() => script.requests.length === 1);
    const recoveryAgent = liveAgent(agentId) as RunningAgent;
    expect(recoveryAgent.recovering).toBe(true);
    await expect(recoveryAgent.call("hi")).rejects.toBeInstanceOf(AgentStoppedError);
    await expect(recoveryAgent.eval("return 1")).rejects.toBeInstanceOf(AgentStoppedError);
    release();
    expect(await recovering).toBe("recovered");
  });

  test("reads at most scanLimit conversations from each store and runs at most concurrency recoveries at once", async () => {
    const stores = [
      new RecordingStore({ persistenceFrequency: "step" }),
      new RecordingStore({ persistenceFrequency: "step" }),
    ];
    for (const store of stores) for (let index = 0; index < 4; index++) await interrupted(store);

    let inFlight = 0;
    let peak = 0;
    script = scriptedModel(
      Array.from({ length: 8 }, () => async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await sleep(30);
        inFlight--;
        return returns("finished");
      }),
    );

    const recovered = await recoverInterrupted({ stores, scanLimit: 3, concurrency: 2 });
    expect(recovered).toHaveLength(6);
    expect(peak).toBe(2);
  });

  test("defaults to three recoveries at once, and does not warn about a configured limiter without rules", async () => {
    configure({
      logger: { info() {}, warn: (text) => void warnings.push(text), error() {} },
      rateLimit: { limiter: new ScriptedLimiter() },
    });
    const store = new RecordingStore({ persistenceFrequency: "step" });
    for (let index = 0; index < 5; index++) await interrupted(store);

    let inFlight = 0;
    let peak = 0;
    script = scriptedModel(
      Array.from({ length: 5 }, () => async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await sleep(30);
        inFlight--;
        return returns("finished");
      }),
    );

    expect(await recoverInterrupted({ stores: [store], scanLimit: 100 })).toHaveLength(5);
    expect(peak).toBe(3);
    expect(warnings).toEqual([]);
  });
});
