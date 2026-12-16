import { abortable } from "../abort.js";
import type { Agent } from "../agent.js";
import { execute, type ParallelResult, parallel, start } from "../api.js";
import { inspect } from "../messages.js";
import { RateLimitedError, type RunningAgent, type TurnResult } from "../running-agent.js";
import { defineTool, type Tool } from "../tool.js";
import { type AgentScope, currentScope } from "../vault.js";

export interface AgentToolOptions {
  /** The agents the code may delegate to. Any other is refused. */
  agents: readonly Agent<unknown>[];
}

/**
 * A tool for delegating tasks to sub-agents. List it among an agent's tools
 * with the agents it may reach:
 *
 *     tools: [agentTool({ agents: [WorkerAgent, ResearchAgent] })]
 *
 * In the agent's code, `AgentTool.call(WorkerAgent, task)` runs one task,
 * `AgentTool.parallel([[WorkerAgent, first], [WorkerAgent, second]])` runs
 * several at once, and `AgentTool.start(WorkerAgent)` returns the id of a
 * sub-agent that keeps its conversation, for `call`, `cast` and `stop`.
 *
 * Two settings of the starting agent bound its sub-agents: `maxSubAgents`
 * (how many run at once: long-lived ones, and the tasks of `call` and
 * `parallel` still running) and `subAgentIdleTimeout`. A long-lived
 * sub-agent also takes only a few messages queued at a time, and stops
 * with the evaluation that started it when that evaluation fails, since
 * its id went with the evaluation's variables. Blocking calls run inside
 * the parent's evaluation, so a whole sub-agent run counts against the
 * parent's `sandboxTimeout` and is stopped with it - raise it for agents
 * that delegate.
 *
 * Sub-agents inherit the parent's store, rate limit and vault. Left out when
 * the agent is served over MCP, where sub-agents would run tasks the caller
 * writes on the application's model.
 */
export function agentTool(options: AgentToolOptions): Tool {
  const allowed = [...options.agents];

  const checkAllowed = (agent: unknown): Agent<unknown> => {
    if (!allowed.includes(agent as Agent<unknown>)) {
      throw new TypeError(
        `agent ${describe(agent)} is not allowed; allowed agents: ${allowed.map((candidate) => candidate.name).join(", ") || "(none)"}`,
      );
    }
    return agent as Agent<unknown>;
  };

  return defineTool({
    name: "AgentTool",
    mcp: false,
    references: allowed,
    summary: "Delegates tasks to sub-agents, one at a time or in parallel.",
    description: () => description(allowed),
    functions: {
      async call(target: unknown, task: unknown): Promise<TurnResult> {
        const signal = currentScope().signal;
        if (typeof target === "string") return queueable(owned(target)).call(task, { signal });
        const agent = checkAllowed(target);
        const release = reserve(owner(), 1);
        try {
          return await execute(agent, task, { signal });
        } finally {
          release();
        }
      },

      async parallel(tasks: unknown, timeout?: number | null): Promise<ParallelResult> {
        if (
          !Array.isArray(tasks) ||
          !tasks.every((pair) => Array.isArray(pair) && pair.length === 2)
        ) {
          throw new TypeError("parallel takes a list of [Agent, task] pairs");
        }
        const pairs = (tasks as [unknown, unknown][]).map(
          ([agent, task]) => [checkAllowed(agent), task] as const,
        );
        const scope = owner();
        if (pairs.length > scope.maxSubAgents) {
          throw new RangeError(
            `parallel got ${pairs.length} tasks, more than this agent may run at once ` +
              `(maxSubAgents is ${scope.maxSubAgents}); split them across calls`,
          );
        }
        const release = reserve(scope, pairs.length);
        try {
          return await parallel(pairs, {
            signal: currentScope().signal,
            timeout: timeout ?? undefined,
          });
        } finally {
          release();
        }
      },

      async start(
        target: unknown,
        task?: unknown,
      ): Promise<{ status: "ok"; id: string } | Extract<TurnResult, { reason: "rate_limited" }>> {
        const agent = checkAllowed(target);
        const scope = owner();
        const signal = currentScope().signal;
        const release = reserve(scope, 1);

        let child: RunningAgent;
        try {
          child = await start(agent, { idleTimeout: scope.subAgentIdleTimeout });
        } catch (error) {
          if (error instanceof RateLimitedError) {
            return { status: "cancel", reason: "rate_limited", violations: error.violations };
          }
          throw error;
        } finally {
          release();
        }
        // The evaluation that asked for it is over, and with it the only
        // code that could learn the id.
        if (signal?.aborted) {
          child.kill();
          throw signal.reason;
        }
        scope.runningAgent.adopt(child);
        if (task !== undefined && task !== null) child.cast(task);
        return { status: "ok", id: child.id };
      },

      cast(id: string, message: unknown): void {
        queueable(owned(id)).cast(message);
      },

      async stop(id: string): Promise<void> {
        await abortable(owned(id).stop(), currentScope().signal);
      },
    },
  });
}

// Sub-agents being started, and one-shot tasks still running, per parent.
// Taken before the first await, so calls racing for the last slot cannot
// all get it.
const reserved = new WeakMap<RunningAgent<unknown>, number>();

function reserve(scope: AgentScope, count: number): () => void {
  const parent = scope.runningAgent;
  const inUse = parent.children.length + (reserved.get(parent) ?? 0);
  if (inUse + count > scope.maxSubAgents) {
    throw new RangeError(
      `this agent already runs ${inUse} sub-agents and may run ${scope.maxSubAgents} at once (maxSubAgents); ` +
        "await the calls under way, or stop a long-lived one with AgentTool.stop",
    );
  }
  reserved.set(parent, (reserved.get(parent) ?? 0) + count);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reserved.set(parent, (reserved.get(parent) ?? 0) - count);
  };
}

const MAX_QUEUED_MESSAGES = 10;

function queueable(child: RunningAgent): RunningAgent {
  if (child.queued >= MAX_QUEUED_MESSAGES) {
    throw new RangeError(
      `this sub-agent already has ${child.queued} messages waiting, as many as it takes; await its replies with AgentTool.call before sending more`,
    );
  }
  return child;
}

function owner(): AgentScope {
  const scope = currentScope().agent;
  if (!scope) throw new Error("AgentTool runs only inside an agent");
  return scope;
}

// An agent reaches only the sub-agents it started: a forged or foreign id
// resolves to nothing.
function owned(id: unknown): RunningAgent {
  const child = owner().runningAgent.children.find(
    (candidate) => candidate.id === id && candidate.running,
  );
  if (!child) {
    throw new Error(
      `${inspect(id)} is not a running sub-agent of this agent - it stopped, was idle too long, ` +
        "or another agent started it. Start one with AgentTool.start, or run a one-off task by passing an agent",
    );
  }
  return child;
}

function describe(agent: unknown): string {
  if (
    typeof agent === "object" &&
    agent !== null &&
    typeof (agent as { name?: unknown }).name === "string"
  ) {
    return (agent as { name: string }).name;
  }
  return inspect(agent);
}

function description(agents: readonly Agent<unknown>[]): string {
  const summaries =
    agents.length === 0
      ? "  (none configured - this tool will throw on any call)"
      : agents
          .map((agent) => {
            const summary = (agent.description.trim().split("\n\n", 1)[0] ?? "").replace(
              /\s+/g,
              " ",
            );
            return `  - \`${agent.name}\` - ${summary}`;
          })
          .join("\n");

  return `\
Delegate work to sub-agents. A sub-agent sees only the task you pass it,
so make the task self-contained.

## Your sub-agents

${summaries}

## One-shot

\`task\` is a string or any JSON value:

    const response = await AgentTool.call(SomeAgent, "Summarize the TypeScript 5.9 changelog");
    return response.result;

Resolves to \`{ status: "ok", result }\`, or \`{ status: "cancel", reason }\`
when the sub-agent could not finish. \`result\` is a string unless the
sub-agent has an output schema. A string may hold JSON - save it first, then
\`JSON.parse\` it in the next execution.

## Parallel

Each task is a full sub-agent run: N calls in sequence take N runs,
\`parallel\` takes about one. Save the results in one execution and shape
them in the next - an error discards the whole execution, sub-agent work
included.

    results = (await AgentTool.parallel([
      [SomeAgent, firstInput],
      [SomeAgent, secondInput],
    ])).result;
    return results;

Resolves to \`{ status: "ok", result: [result1, result2, ...] }\` in task
order, or the first \`{ status: "cancel", reason }\`. Next execution:

    return results.map((result) => result.length);

## Long-lived sub-agent

\`call\` with an agent and \`parallel\` discard the sub-agent when it
finishes. \`start\` keeps it running, so later messages continue its
conversation - use it only when they depend on earlier ones. It resolves to
\`{ status: "ok", id }\`: keep the id in a global and pass it to
\`call(id, message)\`, which waits for the reply, or \`cast(id, message)\`,
which discards the reply. An execution that fails discards its globals and
stops the sub-agents it started.

    writer = (await AgentTool.start(WriterAgent)).id;
    return (await AgentTool.call(writer, "Draft a release note for v2.")).result;

A later execution continues the same conversation:

    await AgentTool.cast(writer, "Also drop the marketing line.");
    return (await AgentTool.call(writer, "Tighten the second paragraph.")).result;

Only a few sub-agents run at once, counting the tasks of \`call\` and
\`parallel\` under way: \`await AgentTool.stop(writer)\` one you are done with.
One left without messages for a while stops on its own.`;
}
