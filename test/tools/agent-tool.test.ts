import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  agentTool,
  configure,
  defineAgent,
  type EvalResult,
  execute,
  lookup,
  MemoryRateLimiter,
  MemoryStore,
  type ModelRequest,
  type RunningAgent,
  start,
} from "../../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  resultValue,
  returns,
  scriptedModel,
} from "../support/scripted-model.js";
import { eventually, RecordingStore, ScriptedLimiter, sleep, uniqueId } from "../support/stores.js";
import { VaultTool } from "../support/tools.js";

// Answers every request with the number of user messages it has seen, so a
// reply shows which turn of which conversation produced it.
const countingModel = async (request: ModelRequest) => ({
  object: returns(`turn ${request.messages.filter((entry) => entry.type === "user").length}`),
});

const ChildAgent = defineAgent({
  name: "ChildAgent",
  description: "Does what it is told.\n\nIn detail.",
  model: countingModel,
});
const StrangerAgent = defineAgent({
  name: "StrangerAgent",
  description: "Not on the list.",
  model: countingModel,
});
const OwnerAgent = defineAgent({
  name: "OwnerAgent",
  description: "Delegates to a sub-agent.",
  tools: [agentTool({ agents: [ChildAgent] })],
});
const ConversationOwnerAgent = defineAgent({
  name: "ConversationOwnerAgent",
  description: "Delegates and remembers.",
  tools: [agentTool({ agents: [ChildAgent] })],
  bindingScope: "conversation",
});

const running: RunningAgent[] = [];
const textOf = (result: EvalResult): string =>
  "text" in result ? result.text : `rate limited: ${result.violations.join(", ")}`;

async function owner(
  agent = OwnerAgent,
  options: Parameters<typeof start>[1] = {},
): Promise<RunningAgent> {
  const started = await start(agent, options);
  running.push(started as RunningAgent);
  return started as RunningAgent;
}

beforeEach(() => configure({ logger: { info() {}, warn() {}, error() {} } }));
afterEach(() => {
  for (const agent of running.splice(0)) agent.kill();
  configure({});
});

describe("one-shot calls", () => {
  test("call runs a task on a listed agent and returns its outcome", async () => {
    const agent = await owner();
    const text = textOf(await agent.eval('return AgentTool.call(ChildAgent, "summarize")'));
    expect(resultValue(text)).toEqual({ status: "ok", result: "turn 1" });
  });

  test("an agent that is not listed is refused, whether it exists or not", async () => {
    const agent = await owner();
    void StrangerAgent;

    const forged = await agent.eval('return AgentTool.call({ __ref: "StrangerAgent" }, "hi")');
    expect(forged).toMatchObject({
      status: "error",
      text: expect.stringContaining("is not allowed; allowed agents: ChildAgent"),
    });
    expect(textOf(await agent.eval('return AgentTool.call(typeof StrangerAgent, "hi")'))).toContain(
      "is not a running sub-agent",
    );
    expect(textOf(await agent.eval("return typeof StrangerAgent"))).toContain('"undefined"');
    expect(textOf(await agent.eval("return ChildAgent"))).toContain('"__ref": "ChildAgent"');
  });

  test("sub-agents inherit the parent's store and link to the parent conversation", async () => {
    const store = new RecordingStore();
    const model = scriptedModel([
      evalAndComplete('return (await AgentTool.call(ChildAgent, "child task")).result'),
    ]);
    const result = await execute(OwnerAgent, "parent task", {
      store,
      agentId: uniqueId("parent"),
      model,
    });
    expect(result).toEqual({ status: "ok", result: "turn 1" });

    const rows = await store.list(10);
    const parent = rows.find((row) => row.agent === "OwnerAgent");
    const child = rows.find((row) => row.agent === "ChildAgent");
    expect(child?.parentAgentId).toBe(parent?.agentId);
    expect(parent?.parentAgentId).toBeUndefined();
    expect(child?.conversationState?.messages[0]?.content).toBe("child task");
  });

  test("sub-agents inherit the vault and know their parent", async () => {
    const Reader = defineAgent({
      name: "ReaderAgent",
      description: "Reads the vault.",
      tools: [VaultTool],
      model: scriptedModel([
        evalAndComplete(
          "return [await VaultTool.read('currentUser'), await VaultTool.parentAgentId(), await VaultTool.agentId()]",
        ),
      ]),
    });
    const Parent = defineAgent({
      name: "ReaderParentAgent",
      description: "Delegates.",
      tools: [agentTool({ agents: [Reader] })],
    });
    const model = scriptedModel([
      evalAndComplete('return (await AgentTool.call(ReaderAgent, "who?")).result'),
    ]);

    const parent = await owner(Parent, { model, vault: { currentUser: "ada" } });
    const result = await parent.call("go");
    expect(result.status).toBe("ok");
    const seen = JSON.parse((result as { result: string }).result);
    expect(seen).toEqual(["ada", parent.id, expect.any(String)]);
    expect(seen[2]).not.toBe(parent.id);
  });

  test("sub-agents inherit the limiter and every rule", async () => {
    const limiter = new ScriptedLimiter();
    const rules = [
      { identity: { ip: "203.0.113.42" }, policy: { windowMs: 60_000, maxAgents: 10 } },
      {
        identity: { ip: "203.0.113.42", tenant: "acme" },
        policy: { windowMs: 1_000, maxAgents: 5 },
      },
    ];
    const agent = await owner(OwnerAgent, { rateLimit: { limiter, rules } });
    await agent.eval('return AgentTool.call(ChildAgent, "do work")');

    const childCalls = limiter.enforced.filter((call) => call.agentId !== agent.id);
    expect(childCalls).toHaveLength(2);
    expect(childCalls[0]?.rules.map((rule) => rule.identity)).toEqual(
      rules.map((rule) => rule.identity),
    );
    expect(childCalls[1]?.rules).toEqual(rules);
  });

  test("a sub-agent whose turn is denied reports back as a value", async () => {
    const limiter = new ScriptedLimiter();
    const identity = { owner: uniqueId() };
    const agent = await owner(OwnerAgent, {
      rateLimit: { limiter, rules: [{ identity, policy: { windowMs: 1_000, maxTokens: 5 } }] },
    });
    const originalEnforce = limiter.enforce.bind(limiter);
    limiter.enforce = async (agentId, rules) => {
      if (agentId !== agent.id) limiter.deny(identity);
      await originalEnforce(agentId, rules);
    };

    const text = textOf(await agent.eval('return AgentTool.call(ChildAgent, "do work")'));
    expect(resultValue(text)).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxTokens"],
    });
  });

  test("a one-shot sub-agent is stopped with the evaluation that called it", async () => {
    let childId: string | undefined;
    const Hanging = defineAgent({
      name: "HangingChildAgent",
      description: "Never answers.",
      tools: [VaultTool],
      model: (request) =>
        new Promise((_resolve, reject) => {
          childId = "seen";
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        }),
    });
    const Parent = defineAgent({
      name: "HangingParentAgent",
      description: "Delegates.",
      tools: [agentTool({ agents: [Hanging] })],
    });
    const store = new RecordingStore();
    const agent = await owner(Parent, { sandboxTimeout: 150, store, agentId: uniqueId() });

    expect(textOf(await agent.eval('return AgentTool.call(HangingChildAgent, "hang")'))).toContain(
      "timed out after 150 ms",
    );
    expect(childId).toBe("seen");
    const child = (await store.list(10)).find((row) => row.agent === "HangingChildAgent");
    await eventually(() => lookup(child?.agentId as string) === undefined);
  });
});

describe("parallel", () => {
  test("collects every result in task order", async () => {
    const agent = await owner();
    const text = textOf(
      await agent.eval('return AgentTool.parallel([[ChildAgent, "a"], [ChildAgent, "b"]])'),
    );
    expect(resultValue(text)).toEqual({ status: "ok", result: ["turn 1", "turn 1"] });
  });

  test("a null timeout is no timeout", async () => {
    const agent = await owner();
    const text = textOf(await agent.eval('return AgentTool.parallel([[ChildAgent, "a"]], null)'));
    expect(resultValue(text)).toEqual({ status: "ok", result: ["turn 1"] });
  });

  test("refuses more tasks than maxSubAgents, before starting any", async () => {
    const store = new RecordingStore();
    const agent = await owner(OwnerAgent, { maxSubAgents: 2, store, agentId: uniqueId() });
    const result = await agent.eval(
      'return AgentTool.parallel([[ChildAgent, "a"], [ChildAgent, "b"], [ChildAgent, "c"]])',
    );

    expect(textOf(result)).toContain("parallel got 3 tasks");
    expect(textOf(result)).toContain("maxSubAgents is 2");
    expect((await store.list(10)).filter((row) => row.agent === "ChildAgent")).toEqual([]);
  });

  test("refuses anything but a list of pairs of listed agents", async () => {
    const agent = await owner();
    expect(textOf(await agent.eval('return AgentTool.parallel([ChildAgent, "a"])'))).toContain(
      "takes a list of [Agent, task] pairs",
    );
    expect(textOf(await agent.eval('return AgentTool.parallel([["ChildAgent", "a"]])'))).toContain(
      "is not allowed",
    );
  });
});

describe("long-lived sub-agents", () => {
  test("hold one conversation across executions", async () => {
    const agent = await owner();
    const first = await agent.eval(`
      writer = (await AgentTool.start(ChildAgent)).id;
      return (await AgentTool.call(writer, "draft")).result;
    `);
    const second = await agent.eval('return (await AgentTool.call(writer, "tighten")).result');

    expect(textOf(first)).toContain("turn 1");
    expect(textOf(second)).toContain("turn 2");
    expect(textOf(second)).toContain("Available variables: `writer`");
  });

  test("start with a task casts it, and cast discards the reply", async () => {
    const agent = await owner();
    const text = textOf(
      await agent.eval(`
        const writer = (await AgentTool.start(ChildAgent, "draft")).id;
        await AgentTool.cast(writer, "more");
        return (await AgentTool.call(writer, "tighten")).result;
      `),
    );
    expect(text).toContain("turn 3");
  });

  test("start with a null task casts nothing", async () => {
    const agent = await owner();
    await agent.eval("writer = (await AgentTool.start(ChildAgent, null)).id");
    await sleep(50);
    expect(agent.children[0]?.messages.filter((entry) => entry.type === "user")).toEqual([]);
  });

  test("a start past maxSubAgents is refused, and stop frees a slot", async () => {
    const agent = await owner(OwnerAgent, { maxSubAgents: 2 });
    await agent.eval(
      "first = (await AgentTool.start(ChildAgent)).id; second = (await AgentTool.start(ChildAgent)).id",
    );

    expect(textOf(await agent.eval("third = (await AgentTool.start(ChildAgent)).id"))).toContain(
      "already runs 2 sub-agents",
    );
    expect(
      (
        await agent.eval(
          "await AgentTool.stop(first); third = (await AgentTool.start(ChildAgent)).id",
        )
      ).status,
    ).toBe("ok");
    expect(agent.children).toHaveLength(2);
    expect(textOf(await agent.eval("return AgentTool.call(first, 'hi')"))).toContain(
      "is not a running sub-agent",
    );
  });

  test("maxSubAgents is read from the agent's settings and from the configured defaults", async () => {
    const SingleChildAgent = defineAgent({
      name: "SingleChildAgent",
      description: "One child.",
      tools: [agentTool({ agents: [ChildAgent] })],
      maxSubAgents: 1,
    });
    const single = await owner(SingleChildAgent);
    await single.eval("first = (await AgentTool.start(ChildAgent)).id");
    expect(textOf(await single.eval("return AgentTool.start(ChildAgent)"))).toContain(
      "already runs 1 sub-agents",
    );

    configure({ maxSubAgents: 0, logger: { info() {}, warn() {}, error() {} } });
    expect(textOf(await (await owner()).eval("return AgentTool.start(ChildAgent)"))).toContain(
      "already runs 0 sub-agents",
    );
  });

  test("a turn's sub-agents stop when it ends, but not those started before it", async () => {
    const model = scriptedModel([
      evalAndComplete("started = (await AgentTool.start(ChildAgent)).id; return started"),
    ]);
    const agent = await owner(OwnerAgent, { model });
    await agent.eval("kept = (await AgentTool.start(ChildAgent)).id");
    const [kept] = agent.children;

    const result = await agent.call("start one");
    const startedId = (result as { result: string }).result;
    expect(lookup(startedId)).toBeUndefined();
    expect(kept?.running).toBe(true);
    expect(agent.children).toEqual([kept]);
  });

  test("a turn's sub-agents run on when variables outlive the turn", async () => {
    const model = scriptedModel([
      evalAndComplete("started = (await AgentTool.start(ChildAgent)).id; return started"),
    ]);
    const agent = await owner(ConversationOwnerAgent, { model });
    const result = await agent.call("start one");

    await sleep(50);
    expect(lookup((result as { result: string }).result)?.running).toBe(true);
  });

  test("a sub-agent nobody messages stops after subAgentIdleTimeout", async () => {
    const agent = await owner(OwnerAgent, { subAgentIdleTimeout: 50 });
    await agent.eval("child = (await AgentTool.start(ChildAgent)).id");
    const [child] = agent.children;

    await child?.stopped;
    expect(child?.running).toBe(false);
    expect(agent.children).toEqual([]);
  });

  test("the sub-agents of an evaluation that fails stop with it, killed at sandboxTimeout or not", async () => {
    const agent = await owner(ConversationOwnerAgent, { sandboxTimeout: 150, maxSubAgents: 2 });
    await agent.eval("kept = (await AgentTool.start(ChildAgent)).id");
    const [kept] = agent.children;

    const timedOut = await agent.eval(
      "child = (await AgentTool.start(ChildAgent)).id; while (true) {}",
    );
    expect(timedOut.status).toBe("error");
    expect(agent.children).toEqual([kept]);

    const failed = await agent.eval(
      'child = (await AgentTool.start(ChildAgent)).id; throw new Error("oops")',
    );
    expect(textOf(failed)).toContain("oops");
    expect(agent.children).toEqual([kept]);
    expect(kept?.running).toBe(true);
    expect(textOf(await agent.eval('return AgentTool.call(ChildAgent, "one-off")'))).toContain(
      "turn 1",
    );
  });

  test("a failed evaluation of a turn stops its sub-agents, so the turn's next one can start more", async () => {
    const model = scriptedModel([
      evalAndContinue('a = (await AgentTool.start(ChildAgent)).id; throw new Error("oops")'),
      evalAndComplete('return AgentTool.call(ChildAgent, "one-off")'),
    ]);
    const agent = await owner(ConversationOwnerAgent, { model, maxSubAgents: 1 });

    const result = await agent.call("delegate");
    expect(result).toEqual({ status: "ok", result: '{"status":"ok","result":"turn 1"}' });
    expect(agent.children).toEqual([]);
  });

  test("only the owner reaches a sub-agent, which stops with it even mid-turn", async () => {
    const Busy = defineAgent({
      name: "BusyChildAgent",
      description: "Never finishes.",
      model: () => new Promise(() => {}),
    });
    const Parent = defineAgent({
      name: "BusyParentAgent",
      description: "Delegates.",
      tools: [agentTool({ agents: [Busy] })],
    });
    const first = await owner(Parent);
    const other = await owner(Parent);

    await first.eval(
      'const id = (await AgentTool.start(BusyChildAgent)).id; await AgentTool.cast(id, "draft")',
    );
    const childId = first.children[0]?.id;
    const child = lookup(childId as string);
    expect(child?.running).toBe(true);

    expect(
      textOf(await other.eval(`return AgentTool.call(${JSON.stringify(childId)}, "hi")`)),
    ).toContain("is not a running sub-agent of this agent");

    await first.stop();
    await child?.stopped;
    expect(lookup(childId as string)).toBeUndefined();
  });

  test("a start under a rate limit is checked before the sub-agent runs, and a denial is a value", async () => {
    const store = new MemoryStore();
    const limiter = new MemoryRateLimiter({ store });
    const ownerId = uniqueId("owner-limited");
    const agent = await owner(OwnerAgent, {
      agentId: ownerId,
      store,
      rateLimit: {
        limiter,
        rules: [{ identity: { owner: ownerId }, policy: { windowMs: 60_000, maxAgents: 1 } }],
      },
    });

    const text = textOf(await agent.eval("return AgentTool.start(ChildAgent)"));
    expect(resultValue(text)).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxAgents"],
    });
    expect(agent.children).toEqual([]);
    expect((await store.list(10)).map((row) => row.agentId)).toEqual([ownerId]);
  });
});

describe("the sub-agent budget", () => {
  // Store reads take a while, as with Postgres, so concurrent starts overlap.
  class SlowStore extends MemoryStore {
    constructor(readonly delay: number) {
      super();
    }

    override async get(agentId: string) {
      await sleep(this.delay);
      return super.get(agentId);
    }
  }

  const busy = { now: 0, peak: 0 };
  const BusyChildAgent = defineAgent({
    name: "BudgetChildAgent",
    description: "Takes a while.",
    model: async () => {
      busy.now++;
      busy.peak = Math.max(busy.peak, busy.now);
      await sleep(50);
      busy.now--;
      return { object: returns("done") };
    },
  });
  const WaitingChildAgent = defineAgent({
    name: "WaitingChildAgent",
    description: "Waits until stopped.",
    model: (request) =>
      new Promise((_resolve, reject) =>
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason)),
      ),
  });
  const BudgetOwnerAgent = defineAgent({
    name: "BudgetOwnerAgent",
    description: "Delegates a lot.",
    tools: [agentTool({ agents: [ChildAgent, BusyChildAgent, WaitingChildAgent] })],
    bindingScope: "conversation",
    maxSubAgents: 2,
  });
  const statuses = `(outcomes) => outcomes.map((outcome) => outcome.status === "fulfilled" ? "ok" : outcome.reason.message).sort()`;

  beforeEach(() => {
    busy.now = 0;
    busy.peak = 0;
  });

  test("starts racing for the last slots cannot run more than maxSubAgents", async () => {
    const agent = await owner(BudgetOwnerAgent, { store: new SlowStore(5) });
    const text = textOf(
      await agent.eval(
        `return (${statuses})(await Promise.allSettled(Array.from({ length: 8 }, () => AgentTool.start(ChildAgent))))`,
      ),
    );

    const outcomes = resultValue(text) as string[];
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(2);
    expect(
      outcomes.filter((outcome) => outcome.includes("already runs 2 sub-agents")),
    ).toHaveLength(6);
    expect(agent.children).toHaveLength(2);
  });

  test("one-shot calls and parallel tasks count against maxSubAgents while they run", async () => {
    const agent = await owner(BudgetOwnerAgent);
    const text = textOf(
      await agent.eval(
        `return (${statuses})(await Promise.allSettled(Array.from({ length: 6 }, () => AgentTool.call(BudgetChildAgent, "go"))))`,
      ),
    );
    const outcomes = resultValue(text) as string[];
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(2);
    expect(busy.peak).toBe(2);

    await agent.eval("kept = (await AgentTool.start(ChildAgent)).id");
    expect(
      textOf(await agent.eval('return AgentTool.parallel([[ChildAgent, "a"], [ChildAgent, "b"]])')),
    ).toContain("already runs 1 sub-agents and may run 2 at once");
    expect(
      resultValue(textOf(await agent.eval('return AgentTool.call(ChildAgent, "one more")'))),
    ).toEqual({ status: "ok", result: "turn 1" });
  });

  test("a sub-agent whose start ends after the evaluation that asked for it is stopped", async () => {
    const store = new SlowStore(150);
    const agent = await owner(BudgetOwnerAgent, { store });
    expect(textOf(await agent.eval("AgentTool.start(ChildAgent); return 1"))).toContain("1");

    await eventually(async () => (await store.list(10)).some((row) => row.agent === "ChildAgent"));
    const child = (await store.list(10)).find((row) => row.agent === "ChildAgent");
    await eventually(() => lookup(child?.agentId as string) === undefined);
    expect(agent.children).toEqual([]);
  });

  test("a long-lived sub-agent takes only a few queued messages", async () => {
    const agent = await owner(BudgetOwnerAgent);
    const text = textOf(
      await agent.eval(`
        const waiting = (await AgentTool.start(WaitingChildAgent)).id;
        let sent = 0;
        try {
          for (let index = 0; index < 50; index++) {
            await AgentTool.cast(waiting, "message " + index);
            sent++;
          }
        } catch (error) {
          return [sent, error.message];
        }
        return [sent];
      `),
    );

    const [sent, error] = resultValue(text) as [number, string];
    expect(sent).toBe(11);
    expect(error).toContain("already has 10 messages waiting");
    expect(agent.children[0]?.queued).toBe(10);
  });
});

test("is left out over MCP and documents the agents it may reach", () => {
  const tool = agentTool({ agents: [ChildAgent] });
  expect(tool.mcp).toBe(false);
  expect(tool.name).toBe("AgentTool");
  expect(tool.references).toEqual([ChildAgent]);
  expect(agentTool({ agents: [] }).describe({} as never).text).toContain(
    "(none configured - this tool will throw on any call)",
  );
  void evalAndContinue;
});
