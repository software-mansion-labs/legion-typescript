import { isDeepStrictEqual } from "node:util";
import { type Agent, definedAgent } from "./agent.js";
import { currentConfiguration, logger } from "./config.js";
import { inspect, isWellFormedText } from "./messages.js";
import { liveAgent } from "./registry.js";
import {
  AgentAlreadyStartedError,
  AgentMismatchError,
  type CallOptions,
  ClaimedElsewhereError,
  RateLimitedError,
  RunningAgent,
  type StartOptions,
  type TurnResult,
  unfinishedTurn,
} from "./running-agent.js";
import type { Store, StorePayload } from "./store.js";
import { currentScope, withoutReservedKeys } from "./vault.js";

/**
 * Starts a long-lived agent that keeps its conversation across calls.
 *
 *     const agent = await start(AssistantAgent);
 *     await agent.call("What is the capital of France?");
 *     await agent.call("And its population?");
 *     await agent.stop();
 *
 * With a store and an `agentId`, the conversation saved under that id is
 * continued. Throws `RateLimitedError` when a rate limit denies the start,
 * `AgentAlreadyStartedError` when a live agent owns the id,
 * `AgentMismatchError` when the stored conversation belongs to another agent
 * definition, and `ClaimedElsewhereError` when the store claims ids across
 * processes and another process is running a turn of the conversation.
 */
export async function start<Output>(
  agent: Agent<Output>,
  options: StartOptions = {},
): Promise<RunningAgent<Output>> {
  return (await RunningAgent.start(agent, options, "normal")).running;
}

/**
 * Runs an agent on a single task and returns the result.
 *
 * Starts a temporary agent, waits for the turn, then stops it. Takes the
 * options of `start`, so a one-off run can continue and save a conversation
 * with `store` and `agentId`. When a live agent already owns that id, the
 * task goes to it instead, with `vault` for that call only, and it is left
 * running; it throws `AgentMismatchError` when that agent runs another
 * definition. The run belongs to its caller: whether its `signal` aborts
 * or its agent is killed, whichever comes first, the turn is closed for
 * good and no recovery runs it again.
 */
export async function execute<Output>(
  agent: Agent<Output>,
  task: unknown,
  options: StartOptions = {},
): Promise<TurnResult<Output>> {
  let running: RunningAgent<Output>;
  try {
    running = await start(agent, options);
  } catch (error) {
    if (error instanceof AgentAlreadyStartedError) {
      const live = error.agent as RunningAgent<Output>;
      if (live.agent !== agent) throw new AgentMismatchError(live.id, live.agent.name);
      return live.call(task, { signal: options.signal, vault: options.vault });
    }
    if (error instanceof RateLimitedError) {
      return { status: "cancel", reason: "rate_limited", violations: error.violations };
    }
    throw error;
  }

  try {
    return await running.call(task);
  } finally {
    await running.stop();
  }
}

/**
 * The live agent that owns `agentId` in this process, if one does. The
 * temporary agent of a recovery is not handed out: `resume` waits for it.
 */
export function lookup(agentId: string): RunningAgent | undefined {
  const live = liveAgent(checkedId(agentId));
  return live?.recovering ? undefined : live;
}

/**
 * Brings a saved conversation back as a running agent.
 *
 * Returns the live agent when one already owns `agentId`, and throws when
 * `vault` holds other values than the ones it was started with, compared
 * deeply: its calls take vault values of their own, with `call`'s `vault`
 * option. Otherwise starts
 * the agent the conversation belongs to - found by the name it was defined
 * under - and, when its process stopped mid-turn, finishes that turn in the
 * background: from a saved checkpoint when one exists, or from a prompt with
 * nothing after it. A turn its caller gave up on, or that was killed, was
 * saved as over and is not run again. While a recovery in this process
 * finishes a turn of the conversation, it waits for that turn and then
 * starts a new agent with these options, and rejects with the reason of
 * `signal` if it aborts first. Throws `ClaimedElsewhereError`
 * while another process runs a turn of it. Returns `undefined` when the
 * store has no conversation of a defined agent under that id, and warns
 * when the conversation names an agent no module imported so far defines.
 *
 * Rate-limit rules are not saved, so pass them again. A `vault` given here,
 * as one given to `start`, stays with the agent for every later call and
 * wins over the values of a caller's `Vault.run`. Pass per-request values,
 * such as the signed-in user, to each call instead: `call(message, { vault })`.
 */
export async function resume(
  agentId: string,
  options: StartOptions = {},
): Promise<RunningAgent | undefined> {
  const store = requiredStore(options, "resume");
  const live = lookup(agentId);
  if (live) return withVault(live, options.vault);

  const agent = storedAgent(await store.get(agentId));
  if (!agent) return undefined;

  try {
    return (await RunningAgent.start(agent, { ...options, agentId, store }, "resume")).running;
  } catch (error) {
    if (error instanceof AgentAlreadyStartedError) return withVault(error.agent, options.vault);
    throw error;
  }
}

function storedAgent(stored: StorePayload | undefined): Agent<unknown> | undefined {
  if (stored?.agent === undefined) return undefined;
  const agent = definedAgent(stored.agent);
  if (!agent) {
    logger().warn(
      `The conversation stored under ${JSON.stringify(stored.agentId)} names the agent ` +
        `${JSON.stringify(stored.agent)}, which no module imported so far defines`,
    );
  }
  return agent;
}

// A live agent keeps the vault it started with, so one asked for with other
// values would act for someone else.
function withVault(
  live: RunningAgent,
  vault: Readonly<Record<string, unknown>> | undefined,
): RunningAgent {
  if (vault === undefined) return live;
  if (!isDeepStrictEqual(withoutReservedKeys(vault), live.vault)) {
    throw new TypeError(
      `the agent running under ${JSON.stringify(live.id)} was started with other vault values; ` +
        "pass this caller's values to each call with its vault option",
    );
  }
  return live;
}

export type RecoverResult = "recovered" | "already_running" | "not_recoverable";

/**
 * Finishes an interrupted run and waits for it.
 *
 * A run is interrupted when its saved status is `"running"` and its last
 * turn never finished. Only root agents are recovered: a recovered parent
 * replays the evaluation that dispatched its sub-agents, so recovering those
 * too could do the same work twice. Unlike `resume`, no live agent is
 * returned - a temporary one drives the turn to its end and stops.
 *
 * The recovered turn was already allowed, so it is not rate limited. With a
 * store that claims ids across processes, as `PostgresStore` does, a turn
 * that a live process is running is skipped, as `"already_running"`, so every
 * process may recover at boot, as in a rolling deploy. Without one, recovery
 * is safe in one process only. Giving up on the recovery, with the `signal`
 * option, stops its agent but leaves the turn running, for a later recovery.
 */
export async function recover(agentId: string, options: StartOptions = {}): Promise<RecoverResult> {
  const store = requiredStore(options, "recover");
  if (liveAgent(checkedId(agentId))) return "already_running";
  const stored = await store.get(agentId);
  if (
    stored?.status !== "running" ||
    stored.parentAgentId !== undefined ||
    !unfinishedTurn(stored.conversationState)
  ) {
    return "not_recoverable";
  }
  const agent = storedAgent(stored);
  if (!agent) return "not_recoverable";

  try {
    const { continued } = await RunningAgent.start(
      agent,
      { rateLimit: { rules: [] }, ...options, agentId, store },
      "recover",
    );
    // Finished by another process between the read above and the claim.
    if (!continued) return "not_recoverable";
    await continued;
    return "recovered";
  } catch (error) {
    if (error instanceof AgentAlreadyStartedError) return "already_running";
    if (error instanceof ClaimedElsewhereError) {
      logger().info(`Recovery skips the agent ${agentId}: another process is running its turn`);
      return "already_running";
    }
    throw error;
  }
}

export interface RecoveryOptions {
  stores: readonly Store[];
  /** How many of each store's newest conversations to look at. */
  scanLimit: number;
  /** Recoveries in flight at once. Default 3. */
  concurrency?: number;
  /**
   * What each recovered agent starts with, from its saved row: the vault its
   * tools read, a rate limit. A row is data anyone with write access to the
   * table can forge, so derive whom the agent acts for from it with care.
   * Default: none.
   */
  startOptions?: (
    stored: StorePayload,
  ) => Omit<StartOptions, "agentId" | "store" | "signal"> | undefined;
}

/**
 * Recovers every interrupted root run among the newest conversations of
 * `stores`. Call it when the application starts, after the modules that
 * define its agents are loaded. Returns the ids it recovered; one that fails
 * is logged and the others go on, and so is one whose agent no module
 * imported so far defines. A turn a live process is running is skipped, so
 * it is safe at every instance's boot.
 *
 * A turn whose process dies after this ran stays `running` until the next
 * call, so call it again later, on a timer for one, or until the next start
 * of its id, which closes it.
 */
export async function recoverInterrupted(options: RecoveryOptions): Promise<string[]> {
  const interrupted: { store: Store; stored: StorePayload }[] = [];
  for (const store of options.stores) {
    for (const stored of await store.list(options.scanLimit)) {
      if (
        stored.status === "running" &&
        stored.parentAgentId === undefined &&
        unfinishedTurn(stored.conversationState)
      ) {
        interrupted.push({ store, stored });
      }
    }
  }

  const recovered: string[] = [];
  const workers = Array.from({ length: Math.max(1, options.concurrency ?? 3) }, async () => {
    for (let next = interrupted.shift(); next; next = interrupted.shift()) {
      const { agentId } = next.stored;
      try {
        const startOptions = options.startOptions?.(next.stored) ?? {};
        if ((await recover(agentId, { ...startOptions, store: next.store })) === "recovered") {
          recovered.push(agentId);
        }
      } catch (error) {
        logger().error(`Recovering the agent ${agentId} failed: ${inspect(error)}`);
      }
    }
  });
  await Promise.all(workers);
  return recovered;
}

export type Task<Output = unknown> = readonly [agent: Agent<Output>, task: unknown];

export type ParallelResult =
  | { status: "ok"; result: unknown[] }
  | Exclude<TurnResult, { status: "ok" }>;

/**
 * Runs several agent tasks at once and collects their results in task
 * order, or returns the first cancellation.
 *
 *     const outcome = await parallel([
 *       [ResearchAgent, "Find recent TypeScript blog posts"],
 *       [AnalysisAgent, "Summarize market trends"],
 *     ]);
 *
 * With a `timeout` or `signal`, giving up stops every run and rejects. A run
 * that throws stops the others too, and the call rejects with its error once
 * they have stopped, so no run goes on unobserved.
 */
export async function parallel(
  tasks: readonly Task[],
  options: CallOptions = {},
): Promise<ParallelResult> {
  const firstFailure = new AbortController();
  const signal = AbortSignal.any([
    firstFailure.signal,
    ...(options.signal ? [options.signal] : []),
    ...(options.timeout === undefined ? [] : [AbortSignal.timeout(options.timeout)]),
  ]);

  const settled = await Promise.allSettled(
    tasks.map(([agent, task]) =>
      execute(agent, task, { signal, vault: options.vault }).catch((error: unknown) => {
        firstFailure.abort(error);
        throw error;
      }),
    ),
  );
  if (firstFailure.signal.aborted) throw firstFailure.signal.reason;
  const results = settled.map((outcome) => (outcome as PromiseFulfilledResult<TurnResult>).value);
  const cancelled = results.find((result) => result.status === "cancel");
  if (cancelled) return cancelled;
  return { status: "ok", result: results.map((result) => (result as { result: unknown }).result) };
}

export type PipelineStep = readonly [
  agent: Agent<unknown>,
  task: string | number | boolean | object | null | ((previous: unknown) => unknown),
];

/**
 * Runs agent tasks one after another. A step's task is a value, or a
 * function that builds it from the previous step's result. Stops at the
 * first cancellation.
 *
 *     const outcome = await pipeline([
 *       [ResearchAgent, "Find recent TypeScript news"],
 *       [WriterAgent, (research) => `Write a summary based on: ${research}`],
 *     ]);
 */
export async function pipeline(steps: readonly PipelineStep[]): Promise<TurnResult> {
  let previous: TurnResult = { status: "ok", result: null };
  for (const [agent, task] of steps) {
    if (previous.status !== "ok") return previous;
    previous = await execute(agent, typeof task === "function" ? task(previous.result) : task);
  }
  return previous;
}

/**
 * Chains an agent task after a previous result, such as `parallel`'s. A
 * cancellation passes through untouched.
 *
 * Not called `then`: a module that exports a `then` function is a thenable,
 * and `await import()` of it never settles.
 */
export async function andThen<Output>(
  previous: TurnResult | ParallelResult,
  agent: Agent<Output>,
  task: (result: never) => unknown,
): Promise<TurnResult<Output>> {
  if (previous.status !== "ok") return previous;
  return execute(agent, (task as (result: unknown) => unknown)(previous.result));
}

function checkedId(agentId: string): string {
  if (!isWellFormedText(agentId)) {
    throw new TypeError(`agentId must be a string, got: ${inspect(agentId)}`);
  }
  return agentId;
}

function requiredStore(options: StartOptions, operation: string): Store {
  const store = options.store ?? currentScope().agent?.store ?? currentConfiguration().store;
  if (!store) {
    throw new TypeError(
      `${operation} requires a store - pass one or set it with configure({ store })`,
    );
  }
  return store;
}
