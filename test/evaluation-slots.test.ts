import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { asPrincipal } from "../src/evaluation-slots.js";
import {
  agentTool,
  configure,
  defineAgent,
  defineTool,
  type EvalResult,
  type RunningAgent,
  start,
} from "../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  resultValue,
  scriptedModel,
} from "./support/scripted-model.js";
import { eventually, sleep } from "./support/stores.js";

const busy = { now: 0, peak: 0 };
const Track = defineTool({
  name: "Track",
  description: "hold(milliseconds)",
  functions: {
    hold: async (milliseconds: number) => {
      busy.now++;
      busy.peak = Math.max(busy.peak, busy.now);
      await sleep(milliseconds);
      busy.now--;
    },
  },
});
const TrackingAgent = defineAgent({
  name: "TrackingAgent",
  description: "Holds its evaluation open.",
  tools: [Track],
});
const NestedChildAgent = defineAgent({
  name: "NestedChildAgent",
  description: "Runs code of its own.",
  model: scriptedModel([evalAndComplete("return 2"), evalAndComplete("return 2")]),
  sandboxTimeout: 1_000,
});
const NestingAgent = defineAgent({
  name: "NestingAgent",
  description: "Delegates from its code.",
  tools: [agentTool({ agents: [NestedChildAgent] })],
});

const running: RunningAgent[] = [];
const textOf = (result: EvalResult): string =>
  "text" in result ? result.text : `rate limited: ${result.violations.join(", ")}`;

async function started(
  ...parameters: Parameters<typeof start<unknown>>
): Promise<RunningAgent<unknown>> {
  const agent = await start(...parameters);
  running.push(agent);
  return agent;
}

beforeEach(() => {
  busy.now = 0;
  busy.peak = 0;
});

afterEach(() => {
  for (const agent of running.splice(0)) agent.kill();
  configure({});
});

describe("maxConcurrentEvaluations", () => {
  test("the process runs no more evaluations at once than it allows", async () => {
    configure({ maxConcurrentEvaluations: 2 });
    const agents = await Promise.all(Array.from({ length: 5 }, () => started(TrackingAgent)));
    const results = await Promise.all(
      agents.map((agent) => agent.eval("await Track.hold(30); return 1")),
    );

    expect(results.map((result) => result.status)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(busy.peak).toBe(2);
  });

  test("the wait for a slot counts against sandboxTimeout, and aborting it rejects", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    const holder = await started(TrackingAgent);
    const waiter = await started(TrackingAgent, { sandboxTimeout: 100 });
    const holding = holder.eval("await Track.hold(400); return 1");
    await sleep(50);

    expect(textOf(await waiter.eval("return 2"))).toContain(
      "timed out after 100 ms waiting for the host",
    );
    const controller = new AbortController();
    const aborted = waiter.eval("return 3", { signal: controller.signal });
    await sleep(20);
    controller.abort(new Error("gave up"));
    await expect(aborted).rejects.toThrow("gave up");
    expect((await holding).status).toBe("ok");
    expect(textOf(await waiter.eval("return 4"))).toContain("4");
  });

  test("a sub-agent's evaluation runs on the slot of the evaluation that called it", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    const agent = await started(NestingAgent);
    const text = textOf(await agent.eval('return AgentTool.call(NestedChildAgent, "go")'));
    expect(resultValue(text)).toEqual({ status: "ok", result: "2" });
  });

  test("a long-lived sub-agent's evaluation runs on the slot of its parent's evaluation under way", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    // Its first task takes two evaluations, the first of them waiting on a
    // tool, so the parent's next evaluation asks for the slot in between.
    const LongLivedChildAgent = defineAgent({
      name: "LongLivedChildAgent",
      description: "Works in steps.",
      tools: [Track],
      sandboxTimeout: 2_000,
      model: async (request) => {
        const last = request.messages.at(-1);
        if (last?.content === "first task") {
          return { object: evalAndContinue("await Track.hold(200); return 1") };
        }
        if (last?.type === "eval_result" && request.messages.at(-3)?.content === "first task") {
          return { object: evalAndComplete("return 'first done'") };
        }
        return { object: evalAndComplete("return 'second done'") };
      },
    });
    const ParentAgent = defineAgent({
      name: "LongLivedParentAgent",
      description: "Delegates to a long-lived sub-agent.",
      tools: [agentTool({ agents: [LongLivedChildAgent] })],
      bindingScope: "conversation",
      sandboxTimeout: 2_000,
    });
    const parent = await started(ParentAgent);
    await parent.eval('child = (await AgentTool.start(LongLivedChildAgent, "first task")).id');
    await eventually(() => busy.now === 1);

    const startedAt = Date.now();
    const text = textOf(await parent.eval('return AgentTool.call(child, "second task")'));
    expect(resultValue(text)).toEqual({ status: "ok", result: "second done" });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  test("a sub-agent's evaluation queued behind its parent's evaluation runs on the slot the parent gets", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    let ask = () => {};
    const QueuedChildAgent = defineAgent({
      name: "QueuedChildAgent",
      description: "Evaluates when told to.",
      sandboxTimeout: 2_000,
      model: async (request) => {
        if (request.messages.at(-1)?.content === "first task") {
          await new Promise<void>((resolve) => {
            ask = resolve;
          });
          return { object: evalAndComplete("return 'first done'") };
        }
        return { object: evalAndComplete("return 'second done'") };
      },
    });
    const ParentAgent = defineAgent({
      name: "QueuedParentAgent",
      description: "Delegates to a long-lived sub-agent.",
      tools: [agentTool({ agents: [QueuedChildAgent] })],
      bindingScope: "conversation",
      sandboxTimeout: 2_000,
    });
    const parent = await started(ParentAgent);
    const holder = await started(TrackingAgent);
    await parent.eval('child = (await AgentTool.start(QueuedChildAgent, "first task")).id');
    const holding = holder.eval("await Track.hold(300); return 1");
    await eventually(() => busy.now === 1);

    const startedAt = Date.now();
    const second = parent.eval('return AgentTool.call(child, "second task")');
    await sleep(50);
    ask();

    expect(resultValue(textOf(await second))).toEqual({ status: "ok", result: "second done" });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect((await holding).status).toBe("ok");
  });

  test("a slot stays taken until the last evaluation on it ends", async () => {
    configure({ maxConcurrentEvaluations: 1 });
    const Gate = defineTool({
      name: "Gate",
      description: "whenHolding()",
      functions: { whenHolding: () => eventually(() => busy.now === 1) },
    });
    const HoldingChildAgent = defineAgent({
      name: "HoldingChildAgent",
      description: "Holds its evaluation open.",
      tools: [Track],
      model: scriptedModel([evalAndComplete("await Track.hold(300); return 'held'")]),
    });
    const ParentAgent = defineAgent({
      name: "OutlivedParentAgent",
      description: "Starts a sub-agent and returns while it evaluates.",
      tools: [agentTool({ agents: [HoldingChildAgent] }), Gate],
    });
    const parent = await started(ParentAgent);
    const other = await started(TrackingAgent);
    await parent.eval('await AgentTool.start(HoldingChildAgent, "hold"); await Gate.whenHolding()');

    expect((await other.eval("await Track.hold(10); return 2")).status).toBe("ok");
    expect(busy.peak).toBe(1);
  });

  test("must be a positive integer", () => {
    expect(() => configure({ maxConcurrentEvaluations: 0 })).toThrow(
      "expected maxConcurrentEvaluations to be a positive integer",
    );
  });
});

describe("maxEvaluationsPerPrincipal", () => {
  test("a principal holds at most half the slots, and its other evaluations wait for its own", async () => {
    configure({ maxConcurrentEvaluations: 4 });
    const agents = await Promise.all(Array.from({ length: 6 }, () => started(TrackingAgent)));
    let malloryDone = 0;
    const mallory = Promise.all(
      agents.slice(0, 4).map((agent) =>
        asPrincipal("mallory", () => agent.eval("await Track.hold(600); return 1")).finally(() => {
          malloryDone++;
        }),
      ),
    );
    await eventually(() => busy.now === 2);

    expect((await (agents[4] as RunningAgent).eval("return 2")).status).toBe("ok");
    expect(
      (await asPrincipal("ada", () => (agents[5] as RunningAgent).eval("return 3"))).status,
    ).toBe("ok");
    expect(malloryDone).toBe(0);
    expect((await mallory).map((result) => result.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(busy.peak).toBe(2);
  });

  test("is configurable, and must be a positive integer", async () => {
    configure({ maxConcurrentEvaluations: 4, maxEvaluationsPerPrincipal: 3 });
    const agents = await Promise.all(Array.from({ length: 4 }, () => started(TrackingAgent)));
    const results = Promise.all(
      agents.map((agent) =>
        asPrincipal("mallory", () => agent.eval("await Track.hold(300); return 1")),
      ),
    );
    await eventually(() => busy.now === 3);
    await sleep(100);
    expect(busy.now).toBe(3);
    expect((await results).map((result) => result.status)).toEqual(["ok", "ok", "ok", "ok"]);

    expect(() => configure({ maxEvaluationsPerPrincipal: 0 })).toThrow(
      "expected maxEvaluationsPerPrincipal to be a positive integer",
    );
  });
});
