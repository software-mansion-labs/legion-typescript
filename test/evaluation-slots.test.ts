import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  agentTool,
  configure,
  defineAgent,
  defineTool,
  type EvalResult,
  type RunningAgent,
  start,
} from "../src/index.js";
import { evalAndComplete, resultValue, scriptedModel } from "./support/scripted-model.js";
import { sleep } from "./support/stores.js";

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
    expect(resultValue(text)).toEqual({ status: "ok", result: 2 });
  });

  test("must be a positive integer", () => {
    expect(() => configure({ maxConcurrentEvaluations: 0 })).toThrow(
      "expected maxConcurrentEvaluations to be a positive integer",
    );
  });
});
