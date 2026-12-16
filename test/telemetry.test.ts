import { afterEach, describe, expect, test } from "vitest";
import { configure, defineAgent, execute, Telemetry, type TelemetryEvent } from "../src/index.js";
import { evalAndContinue, returns, scriptedModel } from "./support/scripted-model.js";
import { MathAgent } from "./support/tools.js";

const lines: { level: string; text: string }[] = [];
const logger = {
  info: (text: string) => void lines.push({ level: "info", text }),
  warn: (text: string) => void lines.push({ level: "warn", text }),
  error: (text: string) => void lines.push({ level: "error", text }),
};
const detachers: (() => void)[] = [];

afterEach(() => {
  for (const detach of detachers.splice(0)) detach();
  lines.length = 0;
  configure({});
});

const turn = () =>
  execute(MathAgent, "add things", {
    model: scriptedModel([evalAndContinue("return MathTool.add(1, 2)"), returns("3")]),
  });

describe("events", () => {
  test("a turn emits its spans in order, each carrying the agent and its id", async () => {
    const events: TelemetryEvent[] = [];
    detachers.push(Telemetry.attach((event) => events.push(event)));
    await turn();

    expect(events.map((event) => event.name)).toEqual([
      "agent.started",
      "agent.message.start",
      "iteration.start",
      "llm.request.start",
      "llm.request.stop",
      "sandbox.eval.start",
      "sandbox.eval.stop",
      "iteration.stop",
      "iteration.start",
      "llm.request.start",
      "llm.request.stop",
      "iteration.stop",
      "agent.message.stop",
      "agent.stopped",
    ]);
    const agentIds = new Set(events.map((event) => event.metadata.agentId));
    expect(agentIds.size).toBe(1);
    expect(events.every((event) => event.metadata.agent === "MathAgent")).toBe(true);
    expect(events.find((event) => event.name === "sandbox.eval.stop")?.metadata).toMatchObject({
      code: "return MathTool.add(1, 2)",
      success: true,
      result: 3,
    });
    expect(events.find((event) => event.name === "llm.request.start")?.metadata).toMatchObject({
      messageCount: 2,
      iteration: 0,
    });
  });

  test("a failed evaluation stops its span with the error", async () => {
    const events: TelemetryEvent[] = [];
    detachers.push(
      Telemetry.attach((event) => event.name === "sandbox.eval.stop" && events.push(event)),
    );
    await execute(MathAgent, "fail", {
      model: scriptedModel([evalAndContinue("throw new Error('boom')"), returns("ok")]),
    });
    expect(events[0]?.metadata).toMatchObject({ success: false, error: "Error: boom (line 1)" });
  });

  test("a span that throws emits an exception event and rethrows", async () => {
    const events: TelemetryEvent[] = [];
    detachers.push(Telemetry.attach((event) => events.push(event)));
    const failure = new Error("inside");

    await expect(
      Telemetry.span("custom", { agent: "X" }, async () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(events.map((event) => event.name)).toEqual(["custom.start", "custom.exception"]);
    expect(events[1]?.metadata).toEqual({ agent: "X", error: failure });
    expect(events[1]?.measurements.duration).toBeTypeOf("number");
  });

  test("a handler that throws does not break the agent or the other handlers", async () => {
    configure({ logger });
    const seen: string[] = [];
    detachers.push(
      Telemetry.attach(() => {
        throw new Error("handler bug");
      }),
    );
    detachers.push(Telemetry.attach((event) => seen.push(event.name)));

    expect(await turn()).toEqual({ status: "ok", result: "3" });
    expect(seen).toContain("agent.message.stop");
    expect(
      lines.some(
        (line) => line.level === "error" && line.text.includes("Telemetry handler failed"),
      ),
    ).toBe(true);
  });

  test("detaching stops the events", async () => {
    const seen: string[] = [];
    Telemetry.attach((event) => seen.push(event.name))();
    await turn();
    expect(seen).toEqual([]);
  });
});

describe("the default logger", () => {
  test("logs a readable line per event, with the code of every evaluation", async () => {
    configure({ logger });
    detachers.push(Telemetry.attachDefaultLogger());
    await turn();

    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("agent:started MathAgent");
    expect(text).toContain('message:start MathAgent "add things"');
    expect(text).toContain("iteration:start MathAgent #0");
    expect(text).toMatch(/llm:start custom model messages=2/);
    expect(text).toContain("eval:start\n      return MathTool.add(1, 2)");
    expect(text).toMatch(/eval:stop ok \d+ms/);
    expect(text).toMatch(/iteration:stop MathAgent #0 action=eval_and_continue \d+ms/);
    expect(text).toMatch(/message:stop MathAgent iterations=2 \d+ms/);
    expect(text).toContain("agent:stopped MathAgent");
    expect(lines.every((line) => line.level === "info")).toBe(true);
  });

  test("logs failed evaluations as warnings and can be limited to some categories", async () => {
    configure({ logger });
    detachers.push(Telemetry.attachDefaultLogger({ events: ["sandbox"], level: "error" }));
    await execute(MathAgent, "fail", {
      model: scriptedModel([evalAndContinue("throw new Error('boom')"), returns("ok")]),
    });

    expect(lines.map((line) => line.level)).toEqual(["error", "warn"]);
    expect(lines[1]?.text).toContain("eval:stop error");
    expect(lines[1]?.text).toContain("Error: boom (line 1)");
  });

  test("marks a sub-agent's lines and names string models", async () => {
    configure({ logger });
    const { agentTool } = await import("../src/index.js");
    const Child = defineAgent({
      name: "LoggedChildAgent",
      description: "Child.",
      model: scriptedModel([returns("done")]),
    });
    const Parent = defineAgent({
      name: "LoggedParentAgent",
      description: "Parent.",
      tools: [agentTool({ agents: [Child] })],
    });
    detachers.push(Telemetry.attachDefaultLogger({ events: ["agent"] }));

    await execute(Parent, "delegate", {
      model: scriptedModel([
        evalAndContinue('return AgentTool.call(LoggedChildAgent, "go")'),
        returns("ok"),
      ]),
    });
    expect(
      lines
        .filter((line) => line.text.startsWith("|>"))
        .map((line) => line.text.replace(/^\|> \S+ /, "")),
    ).toEqual(["agent:started LoggedChildAgent", "agent:stopped LoggedChildAgent"]);
    expect(lines.filter((line) => line.text.startsWith("| "))).toHaveLength(2);
  });

  test("warns about tool calls still running after their evaluation", () => {
    configure({ logger });
    detachers.push(Telemetry.attachDefaultLogger({ events: ["sandbox"] }));
    Telemetry.emit(
      "sandbox.tool_calls_overdue",
      { toolCalls: 3 },
      { agent: "X", running: { "Orders.track": 2, "Orders.list": 1 } },
    );
    expect(lines).toEqual([
      { level: "warn", text: "|      eval:tool_calls_overdue X Orders.track=2 Orders.list=1" },
    ]);
  });

  test("warns about an event it does not know instead of failing", () => {
    configure({ logger });
    detachers.push(Telemetry.attachDefaultLogger());
    Telemetry.emit("mcp.call.unknown", {}, { agent: "X" });
    expect(lines).toEqual([{ level: "warn", text: "Telemetry: unhandled event mcp.call.unknown" }]);
  });
});
