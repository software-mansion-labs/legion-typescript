import { describe, expect, test } from "vitest";
import { andThen, defineAgent, type ModelRequest, parallel, pipeline } from "../src/index.js";
import { returns } from "./support/scripted-model.js";
import { sleep } from "./support/stores.js";

const lastUserMessage = (request: ModelRequest) => String(request.messages.at(-1)?.content);

function echoing(name: string, delay = 0) {
  return defineAgent({
    name,
    description: `Echoes as ${name}.`,
    model: async (request) => {
      await sleep(delay);
      return { object: returns(`${name}: ${lastUserMessage(request)}`) };
    },
  });
}

const ResearchAgent = echoing("ResearchAgent", 60);
const WriterAgent = echoing("WriterAgent");
const StuckAgent = defineAgent({
  name: "StuckAgent",
  description: "Never gets anywhere.",
  maxIterations: 0,
  model: async () => ({ object: returns("unreachable") }),
});

describe("parallel", () => {
  test("collects every agent's result in task order, running them at once", async () => {
    const started = Date.now();
    const outcome = await parallel([
      [ResearchAgent, "first"],
      [WriterAgent, "second"],
      [ResearchAgent, "third"],
    ]);

    expect(outcome).toEqual({
      status: "ok",
      result: ["ResearchAgent: first", "WriterAgent: second", "ResearchAgent: third"],
    });
    expect(Date.now() - started).toBeLessThan(170);
  });

  test("returns the cancellation if any agent is cancelled", async () => {
    expect(
      await parallel([
        [WriterAgent, "fine"],
        [StuckAgent, "stuck"],
      ]),
    ).toEqual({
      status: "cancel",
      reason: "reached_max_iterations",
    });
  });

  test("an empty list is an empty result", async () => {
    expect(await parallel([])).toEqual({ status: "ok", result: [] });
  });

  test("rejects when the agents outlast the timeout, and stops them", async () => {
    let aborted = false;
    const Slow = defineAgent({
      name: "SlowParallelAgent",
      description: "Slow.",
      model: (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(request.signal?.reason);
          });
        }),
    });

    await expect(
      parallel(
        [
          [Slow, "a"],
          [WriterAgent, "b"],
        ],
        { timeout: 80 },
      ),
    ).rejects.toThrow(/timed out|timeout/i);
    expect(aborted).toBe(true);
  });
});

describe("pipeline", () => {
  test("runs steps in order with static tasks", async () => {
    const order: string[] = [];
    const first = defineAgent({
      name: "FirstStepAgent",
      description: "x",
      model: async () => {
        order.push("first");
        return { object: returns("one") };
      },
    });
    const second = defineAgent({
      name: "SecondStepAgent",
      description: "x",
      model: async () => {
        order.push("second");
        return { object: returns("two") };
      },
    });

    expect(
      await pipeline([
        [first, "a"],
        [second, "b"],
      ]),
    ).toEqual({ status: "ok", result: "two" });
    expect(order).toEqual(["first", "second"]);
  });

  test("threads the previous result into function steps", async () => {
    const outcome = await pipeline([
      [ResearchAgent, "find news"],
      [WriterAgent, (research) => `summarize <${research}>`],
      [WriterAgent, (draft) => `polish <${draft}>`],
    ]);
    expect(outcome).toEqual({
      status: "ok",
      result: "WriterAgent: polish <WriterAgent: summarize <ResearchAgent: find news>>",
    });
  });

  test("halts on a cancellation and skips the steps after it", async () => {
    let ran = false;
    const outcome = await pipeline([
      [StuckAgent, "stuck"],
      [
        WriterAgent,
        () => {
          ran = true;
          return "never";
        },
      ],
    ]);
    expect(outcome).toEqual({ status: "cancel", reason: "reached_max_iterations" });
    expect(ran).toBe(false);
  });

  test("an empty pipeline has nothing to return", async () => {
    expect(await pipeline([])).toEqual({ status: "ok", result: null });
  });
});

describe("andThen", () => {
  test("chains after a successful result", async () => {
    const findings = await parallel([
      [ResearchAgent, "a"],
      [ResearchAgent, "b"],
    ]);
    const outcome = await andThen(
      findings,
      WriterAgent,
      (results: string[]) => `combine ${results.length}`,
    );
    expect(outcome).toEqual({ status: "ok", result: "WriterAgent: combine 2" });
  });

  test("passes a cancellation through without running", async () => {
    let ran = false;
    const cancelled = { status: "cancel", reason: "reached_max_retries" } as const;
    const task = () => {
      ran = true;
      return "ignored";
    };
    expect(await andThen(cancelled, WriterAgent, task)).toBe(cancelled);
    expect(ran).toBe(false);
  });
});

test("the package entry point is not a thenable, so a dynamic import of it settles", async () => {
  const entry = await import("../src/index.js");
  expect("then" in entry).toBe(false);
});
