import { AsyncLocalStorage } from "node:async_hooks";
import { abortable } from "./abort.js";
import type { Agent } from "./agent.js";
import {
  type AgentConfig,
  currentConfiguration,
  logger,
  pickConfig,
  resolveConfig,
  warnUnknownKeys,
} from "./config.js";
import { formatResult, runEval } from "./eval.js";
import {
  type ExecutorResult,
  runExecutor,
  type TurnOutcome,
  type TurnProgress,
} from "./executor.js";
import {
  byteLength,
  inspect,
  isWellFormedText,
  type Message,
  message,
  truncateContent,
  userContent,
} from "./messages.js";
import { checkModel } from "./model.js";
import { systemPrompt } from "./prompt.js";
import {
  type CompleteRule,
  type LimitName,
  RateLimitExceededError,
  type RateLimitOptions,
  type ResolvedRateLimit,
  resolveRateLimit,
  type Spend,
} from "./rate-limiter.js";
import { claim, liveAgent, release } from "./registry.js";
import type { EvalOutcome, Sandbox } from "./sandbox/sandbox.js";
import {
  type ConversationState,
  type ExecutorState,
  persistenceFrequency,
  type Store,
  type StorePayload,
  type UsageEntry,
} from "./store.js";
import { Telemetry } from "./telemetry.js";
import type { Tool } from "./tool.js";
import { type AgentScope, currentScope, runInScope, withoutReservedKeys } from "./vault.js";

export interface RateLimited {
  status: "cancel";
  reason: "rate_limited";
  violations: LimitName[];
}

/**
 * How a turn ended: with a result, or cancelled by a limit. A cancellation
 * is a value, not an error, so a cancelled sub-agent reports back to its
 * caller instead of failing it.
 */
export type TurnResult<Output = unknown> =
  | { status: "ok"; result: Output | null }
  | { status: "cancel"; reason: "reached_max_iterations" | "reached_max_retries" }
  | RateLimited;

/** What the agent's model would read after the code ran: the result, or the error. */
export type EvalResult =
  | { status: "ok"; text: string }
  | { status: "error"; text: string }
  | RateLimited;

export interface StartOptions extends Partial<AgentConfig> {
  /** Persists the conversation. Overrides the configured store. */
  store?: Store;
  /**
   * The key the conversation is saved under; it names one conversation, not
   * one user. Needs a store. Generated when left out - read it back from
   * `agent.id`. An id belongs to at most one live agent, and to one agent
   * definition.
   */
  agentId?: string;
  /** The limiter and the rules checked when the agent starts and before every turn. */
  rateLimit?: RateLimitOptions;
  /**
   * Values the agent's tools read with `Vault`, on top of the ones in scope
   * where each call is made. They stay with the agent, so they say whom it
   * acts for whoever calls it.
   */
  vault?: Readonly<Record<string, unknown>>;
  /** Ties the agent to a lifetime: aborting stops it at once, mid-turn or not. */
  signal?: AbortSignal;
  /**
   * @internal Messages of `eval` steps the conversation keeps, the oldest
   * dropped first. The MCP server bounds them, since its host model keeps its
   * own history.
   */
  evalHistory?: number;
}

export interface CallOptions {
  /**
   * Aborting gives up on the call: one still queued never runs, one under
   * way is stopped and closed, as `kill` closes a turn.
   */
  signal?: AbortSignal;
  /** Milliseconds to wait before giving up the same way. */
  timeout?: number;
  /** Vault values for this call only, on top of the agent's own. */
  vault?: Readonly<Record<string, unknown>>;
}

export interface EvalOptions extends CallOptions {
  /** Refuse the call unless the agent runs this definition. */
  requireAgent?: Agent<unknown>;
  /** Refuse the call unless the agent runs this sandbox. */
  requireSandbox?: Sandbox;
  /** Tools left out for this call only: the code cannot call them and `Help` does not list them. */
  excludeTools?: readonly Tool[] | ((tool: Tool) => boolean);
}

export class AgentStoppedError extends Error {
  override readonly name = "AgentStoppedError";
  constructor(readonly agentId: string) {
    super(`agent ${agentId} has stopped`);
  }
}

export class AgentAlreadyStartedError extends Error {
  override readonly name = "AgentAlreadyStartedError";
  constructor(readonly agent: RunningAgent<unknown>) {
    super(`an agent is already running under the id ${JSON.stringify(agent.id)}`);
  }
}

export class AgentMismatchError extends Error {
  override readonly name = "AgentMismatchError";
  constructor(
    readonly agentId: string,
    /** Name of the agent the stored conversation belongs to. */
    readonly stored: string,
  ) {
    super(
      `the conversation stored under ${JSON.stringify(agentId)} belongs to the agent ${stored}`,
    );
  }
}

/**
 * Another process is running a turn of the conversation under `agentId`.
 * Thrown by a start, `call` or `execute` whose store claims ids across
 * processes, as `PostgresStore` does. Nothing was saved and nothing runs.
 */
export class ClaimedElsewhereError extends Error {
  override readonly name = "ClaimedElsewhereError";
  constructor(readonly agentId: string) {
    super(`another process is running a turn of this conversation (${JSON.stringify(agentId)})`);
  }
}

/** Thrown by `start` when a rate limit denies it. Nothing is left running or saved. */
export class RateLimitedError extends Error {
  override readonly name = "RateLimitedError";
  constructor(readonly violations: LimitName[]) {
    super(`rate limit exceeded (${violations.join(", ")})`);
  }
}

export type StartMode = "normal" | "resume" | "recover";

const START_ONLY_OPTIONS = ["store", "agentId", "rateLimit", "vault", "signal", "evalHistory"];

const REQUEST_CANCELLED =
  "This request was cancelled before it finished. Do not continue it unless you are asked again.";
const CODE_CANCELLED =
  "The code above was stopped before it finished, because the request was cancelled. What it " +
  "already did stands; its variables were discarded and do not exist. Do not run it again " +
  "unless you are asked.";
const REQUEST_INTERRUPTED =
  "This request was interrupted before it finished. Do not continue it unless you are asked again.";

/**
 * Whether a stored conversation stopped mid-turn: behind a checkpoint, or on
 * a prompt with nothing after it. Resume and recovery finish only such a
 * turn - an `eval` step leaves neither.
 */
export function unfinishedTurn(state: ConversationState | undefined): boolean {
  if (!state) return false;
  if (state.executorState) return true;
  return state.messages.at(-1)?.type === "user";
}

/**
 * A started agent: one conversation, kept across calls.
 *
 * Calls are handled one at a time, in the order they arrive. Each runs in
 * the async context it was made in, so its tools read the caller's `Vault`
 * values under the agent's own `vault`, and nothing of an earlier caller's.
 * The turn a resume or recovery finishes runs in the context it was started
 * in.
 */
export class RunningAgent<Output = unknown> {
  /** The agent's definition. */
  readonly agent: Agent<Output>;
  /** The id the conversation is saved under. */
  readonly id: string;
  /** Resolves once the agent has stopped. */
  readonly stopped: Promise<void>;

  readonly #config: AgentConfig;
  readonly #store: Store | undefined;
  readonly #stepPersistence: boolean;
  readonly #trackUsage: boolean;
  readonly #rateLimit: ResolvedRateLimit;
  readonly #vault: Readonly<Record<string, unknown>>;
  readonly #evalHistory: number;
  readonly #parentAgentId: string | undefined;
  readonly #mode: StartMode;
  readonly #lifetime = new AbortController();
  readonly #children = new Set<RunningAgent<unknown>>();

  #sandbox!: Sandbox;
  #scope!: AgentScope;
  #messages: readonly Message[] = [];
  #bindings: unknown;
  #baseBindings: unknown;
  #usage: UsageEntry[] | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #busy = false;
  #closed = false;
  #announced = false;
  #finalized = false;
  #claims = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #resolveStopped!: () => void;

  private constructor(agent: Agent<Output>, options: StartOptions, mode: StartMode) {
    const scope = currentScope();
    const configuration = currentConfiguration();

    const store = options.store ?? scope.agent?.store ?? configuration.store;
    if (options.agentId !== undefined) {
      if (!isWellFormedText(options.agentId) || options.agentId === "") {
        throw new TypeError(`agentId must be a non-empty string, got: ${inspect(options.agentId)}`);
      }
      if (!store) {
        throw new TypeError(
          "agentId requires a store - pass one or set it with configure({ store })",
        );
      }
    }

    this.agent = agent;
    this.id = options.agentId ?? crypto.randomUUID();
    this.#store = store;
    this.#stepPersistence = persistenceFrequency(store) === "step";
    this.#trackUsage = configuration.trackUsage ?? true;
    this.#rateLimit = resolveRateLimit(options.rateLimit);
    if (this.#rateLimit.rules.length > 0) {
      this.#rateLimit.limiter?.checkStore?.(store, this.#trackUsage, this.#rateLimit.rules);
    }
    this.#config = resolveConfig(agent.config, pickConfig(options));
    warnUnknownKeys(options, START_ONLY_OPTIONS);

    this.#vault = withoutReservedKeys(options.vault ?? {});
    this.#evalHistory = options.evalHistory ?? Number.POSITIVE_INFINITY;
    this.#parentAgentId = scope.agent?.agentId;
    this.#mode = mode;
    this.stopped = new Promise((resolve) => {
      this.#resolveStopped = resolve;
    });

    const owner = claim(this.id, this as RunningAgent<unknown>);
    if (owner) throw new AgentAlreadyStartedError(owner);

    if (options.signal) {
      if (options.signal.aborted) this.kill(options.signal.reason);
      else {
        const onAbort = () => this.kill(options.signal?.reason);
        options.signal.addEventListener("abort", onAbort, { once: true });
        void this.stopped.then(() => options.signal?.removeEventListener("abort", onAbort));
      }
    }
  }

  /**
   * @internal The one way to start an agent. `continued` settles when the
   * turn a resume or recovery had to finish is over, and is `undefined` when
   * there was none to finish.
   */
  static async start<Output>(
    agent: Agent<Output>,
    options: StartOptions,
    mode: StartMode,
  ): Promise<{ running: RunningAgent<Output>; continued: Promise<void> | undefined }> {
    // A start under an id a recovery is finishing waits for that turn, and
    // reads what it saved.
    if (mode !== "recover" && options.agentId !== undefined) {
      await recoveryOver(options.agentId, options.signal);
    }
    const running = new RunningAgent(agent, options, mode);

    let interrupted: ExecutorState | null | undefined;
    try {
      // Closed before the queue moves on, so a call that a concurrent start
      // queued here never runs on a conversation this start refused.
      interrupted = await running.#enqueue(() =>
        running.#initialize(mode).catch((error: unknown) => {
          running.#closed = true;
          throw error;
        }),
      );
    } catch (error) {
      running.#finalize();
      throw error;
    }

    let continued: Promise<void> | undefined;
    if (interrupted !== undefined) {
      const executorState = interrupted;
      continued = running.#enqueue(async () => {
        try {
          await running.#runTurn(executorState, running.#lifetime.signal);
        } finally {
          await running.#release();
        }
      });
      if (mode === "recover") {
        continued = continued.finally(() => running.stop());
      } else {
        continued.catch((error: unknown) => {
          if (!running.#closed)
            logger().error(`${agent.name} failed to finish a resumed turn: ${inspect(error)}`);
        });
      }
    } else if (mode === "recover") {
      await running.stop();
    }

    return { running, continued };
  }

  /** Whether the agent is still running. */
  get running(): boolean {
    return !this.#closed;
  }

  /** The conversation so far, system prompt first. */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  /**
   * Sends a message and waits for the turn's result. A message is text, a
   * content part (`image`, `imageUrl`, `file`, `text`) or a list of them;
   * anything else is rendered as text.
   *
   * Rejects with `ClaimedElsewhereError`, the message neither kept nor
   * saved, when the store claims ids across processes and another process
   * is running a turn of the conversation.
   */
  call(input: unknown, options: CallOptions = {}): Promise<TurnResult<Output>> {
    if (this.#mode === "recover") return Promise.reject(new AgentStoppedError(this.id));
    const signal = callSignal(options);
    return this.#enqueue(
      () => this.#handleMessage(input, this.#turnSignal(signal)),
      signal,
      options.vault,
    );
  }

  /** Sends a message without waiting for the result. */
  cast(input: unknown): void {
    this.call(input).catch((error: unknown) => {
      if (!(error instanceof AgentStoppedError)) {
        logger().error(`${this.agent.name} failed a cast message: ${inspect(error)}`);
      }
    });
  }

  /**
   * Runs `code` in the agent's sandbox and returns what its model would
   * read. This is the agent without its model: nothing is sent to an LLM,
   * the code is taken as the agent's own step, evaluated with its tools,
   * limits, eval guard and variables, appended to the conversation and saved
   * like a turn. It is what the MCP server runs for a host's model.
   *
   * Variables persist between calls unless `bindingScope` is `"iteration"`.
   */
  eval(code: string, options: EvalOptions = {}): Promise<EvalResult> {
    if (this.#mode === "recover") return Promise.reject(new AgentStoppedError(this.id));
    const signal = callSignal(options);
    return this.#enqueue(
      () => this.#handleEval(code, options, this.#turnSignal(signal)),
      signal,
      options.vault,
    );
  }

  /**
   * Stops the agent after the call it is handling, if any. Calls still
   * queued are rejected with `AgentStoppedError`. With a store, the
   * conversation is on record and a later start under the same id continues
   * it.
   */
  async stop(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      await this.#tail;
      this.#finalize();
    }
    await this.stopped;
  }

  /**
   * Stops the agent at once, abandoning the turn it is in. The abandoned
   * turn is closed for good: the steps it finished stay in the conversation,
   * followed by a note telling the model the request was cancelled, and it
   * is saved with its usage. `stopped` resolves once that save is done.
   */
  kill(reason?: unknown): void {
    if (this.#lifetime.signal.aborted) return;
    this.#closed = true;
    this.#lifetime.abort(reason ?? new AgentStoppedError(this.id));
    for (const child of this.#children) child.kill();
    // The id stays taken until the abandoned call has saved, so a new agent
    // under it never has its rows overwritten by this one.
    if (this.#busy) void this.#tail.then(() => this.#finalize());
    else this.#finalize();
  }

  /**
   * @internal Ties `child` to this agent: it is stopped when this agent
   * stops, and at the end of the turn that adopted it unless variables
   * outlive turns, since its id goes with them.
   */
  adopt(child: RunningAgent<unknown>): void {
    if (this.#finalized) {
      child.kill();
      return;
    }
    this.#children.add(child);
    void child.stopped.then(() => this.#children.delete(child));
  }

  /** @internal The agent's own vault values, as its start gave them. */
  get vault(): Readonly<Record<string, unknown>> {
    return this.#vault;
  }

  /**
   * @internal Whether this is the temporary agent of a recovery. It finishes
   * one turn and stops, refuses calls, and is never handed out.
   */
  get recovering(): boolean {
    return this.#mode === "recover";
  }

  /** @internal Calls waiting for the one under way, if any, to finish. */
  get queued(): number {
    return this.#queued;
  }

  /** @internal The live agents this one adopted. */
  get children(): readonly RunningAgent<unknown>[] {
    return [...this.#children];
  }

  // Lifecycle ----------------------------------------------------------------

  async #initialize(mode: StartMode): Promise<ExecutorState | null | undefined> {
    this.#sandbox =
      this.#config.sandbox ?? (await import("./sandbox/javascript.js")).javascriptSandbox;
    await checkModel(this.#config.model);

    // Held through the read of the row, the decision and the save, so no
    // other process runs a turn of the conversation in between. A turn left
    // to finish takes the claim over.
    await this.#claim();
    let interrupted: ExecutorState | null | undefined;
    try {
      interrupted = await this.#restore(mode);
    } catch (error) {
      await this.#release();
      throw error;
    }
    if (interrupted === undefined) await this.#release();
    return interrupted;
  }

  async #restore(mode: StartMode): Promise<ExecutorState | null | undefined> {
    const stored = await this.#store?.get(this.id);
    if (stored?.agent !== undefined && stored.agent !== this.agent.name) {
      throw new AgentMismatchError(this.id, stored.agent);
    }

    this.#scope = {
      agentId: this.id,
      parentAgentId: this.#parentAgentId,
      agent: this.agent as Agent<unknown>,
      runningAgent: this as RunningAgent<unknown>,
      sandbox: this.#sandbox,
      store: this.#store,
      rateLimit: this.#rateLimit,
      maxSubAgents: this.#config.maxSubAgents,
      subAgentIdleTimeout: this.#config.subAgentIdleTimeout,
      excludedTools: [],
      currentAction: undefined,
    };

    // A start is checked against `maxAgents` only, so it counts the agent
    // from its start. Every turn checks the other limits anyway, and denying
    // a start on spent tokens would fail every restart of a crashed agent.
    // Resumed and recovered runs finish work that was already allowed.
    if (mode === "normal") {
      const startRules = this.#rateLimit.rules
        .filter((rule) => rule.policy.maxAgents !== undefined)
        .map((rule) => ({
          ...rule,
          policy: { windowMs: rule.policy.windowMs, maxAgents: rule.policy.maxAgents },
        }));
      const violations = await this.#enforceRateLimit(startRules);
      if (violations) throw new RateLimitedError(violations);
    }

    const prompt = await this.#inAgentScope(() =>
      systemPrompt(this.agent as Agent<unknown>, this.#config, this.#sandbox),
    );
    this.#emit("agent.started");
    this.#announced = true;

    const state = stored?.conversationState;
    const interrupted = state?.executorState ?? null;
    // Only a turn whose process died under it is finished: one its caller
    // gave up on, or that was killed, was closed, and one a live process
    // runs holds the claim.
    const continuing = mode !== "normal" && stored?.status === "running" && unfinishedTurn(state);
    const leftBehind = stored?.status === "running" && !continuing;
    this.#messages = [message("system", prompt), ...(state?.messages ?? [])];
    if (leftBehind && unfinishedTurn(state)) {
      this.#messages = [...this.#messages, message("error", REQUEST_INTERRUPTED)];
    }
    this.#baseBindings = state?.baseBindings;
    this.#bindings = state?.bindings;
    // A start that does not finish a checkpoint's turn abandons it, so it
    // keeps what the turn would have gone back to. A resume or recovery
    // finishes the turn, with the variables its checkpoint saved.
    if (!continuing && interrupted) {
      this.#bindings =
        this.#config.bindingScope === "conversation"
          ? state?.bindings
          : this.#config.bindingScope === "turn"
            ? state?.baseBindings
            : undefined;
    }
    this.#usage = this.#trackUsage ? [...(stored?.usage ?? [])] : undefined;

    await this.#save({
      agent: this.agent.name,
      parentAgentId: this.#parentAgentId,
      // `maxAgents` counts a conversation from its first start: reopening an
      // old one is no new agent.
      startedAt: stored?.startedAt === undefined ? new Date() : undefined,
      usage: this.#usage,
      // A turn left running and not finished now is over, and must hold no
      // `maxRunningAgents` slot or be finished at the next boot.
      ...(leftBehind
        ? { status: "idle" as const, conversationState: this.#conversationState() }
        : {}),
    });

    return continuing ? interrupted : undefined;
  }

  async #claim(): Promise<void> {
    if (!this.#store?.claim) return;
    if (!(await this.#store.claim(this.id))) throw new ClaimedElsewhereError(this.id);
    this.#claims++;
  }

  async #release(): Promise<void> {
    if (this.#claims === 0) return;
    this.#claims--;
    try {
      await this.#store?.release?.(this.id);
    } catch (error) {
      logger().error(
        `${this.agent.name} failed to release its claim on ${this.id}: ${inspect(error)}`,
      );
    }
  }

  #finalize(): void {
    if (this.#finalized) return;
    this.#finalized = true;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    for (const child of this.#children) child.kill();
    // Claims a turn never got to release: it was stopped before it started.
    while (this.#claims > 0) void this.#release();
    release(this.id, this as RunningAgent<unknown>);
    if (this.#announced) this.#emit("agent.stopped");
    this.#resolveStopped();
  }

  #emit(name: string): void {
    Telemetry.emit(
      name,
      { systemTime: Date.now() },
      {
        agent: this.agent.name,
        agentId: this.id,
        ...(this.#parentAgentId === undefined ? {} : { parentAgentId: this.#parentAgentId }),
      },
    );
  }

  #enqueue<Result>(
    work: () => Promise<Result>,
    signal?: AbortSignal,
    vault: Readonly<Record<string, unknown>> = {},
  ): Promise<Result> {
    if (this.#closed) return Promise.reject(new AgentStoppedError(this.id));

    // The work runs for whoever asked for it: in their async context, with
    // their vault values under the agent's own and this call's on top.
    const enterCallerContext = AsyncLocalStorage.snapshot();
    const values = {
      ...currentScope().values,
      ...this.#vault,
      ...withoutReservedKeys(vault),
    };

    let started = false;
    this.#queued++;
    const turn = this.#tail.then(async () => {
      started = true;
      this.#queued--;
      if (this.#closed) throw this.#lifetime.signal.reason ?? new AgentStoppedError(this.id);
      // The caller gave up while the call waited: run now, it would act for
      // nobody, and the caller's retry would run it again.
      signal?.throwIfAborted();
      this.#busy = true;
      try {
        return await enterCallerContext(() => this.#inAgentScope(work, {}, values));
      } finally {
        this.#busy = false;
        this.#resetIdle();
      }
    });
    this.#tail = turn.catch(() => {});
    if (!signal) return turn;

    // A caller that gives up on a call still waiting behind others is
    // answered at once, and the call never runs. One under way sees the
    // signal itself and answers once it has saved how it ended.
    return new Promise<Result>((resolve, reject) => {
      const onAbort = () => {
        if (!started) reject(signal.reason);
      };
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      void turn.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  #inAgentScope<Result>(
    work: () => Result,
    overrides: Partial<AgentScope> = {},
    values = currentScope().values,
  ): Result {
    return runInScope(
      {
        values,
        agent: this.#scope && { ...this.#scope, ...overrides },
        signal: this.#lifetime.signal,
      },
      work,
    );
  }

  #turnSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([this.#lifetime.signal, signal]) : this.#lifetime.signal;
  }

  #resetIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (this.#closed || !Number.isFinite(this.#config.idleTimeout)) return;
    this.#idleTimer = setTimeout(() => {
      if (!this.#busy) void this.stop();
    }, this.#config.idleTimeout);
    this.#idleTimer.unref?.();
  }

  // Turns --------------------------------------------------------------------

  async #handleMessage(input: unknown, signal: AbortSignal): Promise<TurnResult<Output>> {
    await this.#claim();
    try {
      const violations = await this.#enforceRateLimit(this.#rateLimit.rules);
      if (violations) return { status: "cancel", reason: "rate_limited", violations };

      let kept = false;
      try {
        // Saved before the turn runs, so whoever reads the store sees the
        // message without waiting for the answer.
        const content = userContent(input, this.#config.maxMessageLength);
        this.#messages = [...this.#messages, message("user", content)];
        kept = true;
        await this.#save({ conversationState: this.#conversationState(), status: "running" });
      } catch (error) {
        if (kept) await this.#closeTurn(this.#messages, REQUEST_INTERRUPTED);
        else await this.#save({ status: "idle" }).catch(() => {});
        throw error;
      }
      return (await this.#runTurn(null, signal)) as TurnResult<Output>;
    } finally {
      await this.#release();
    }
  }

  // A turn that ends without an answer - its caller gave up, the agent was
  // killed, a save during it or the model's setup failed - is closed: the steps it
  // finished stay, a note tells the model the request was dropped, and it is
  // saved idle with what it spent. So neither the next turn's model, nor a
  // limit, nor a later resume or recovery takes it for one still under way.
  async #closeTurn(messages: readonly Message[], note: string): Promise<void> {
    this.#messages = [...messages, message("error", note)];
    await this.#save({
      conversationState: this.#conversationState(),
      status: "idle",
      usage: this.#usage,
    }).catch(() => {});
  }

  async #runTurn(executorState: ExecutorState | null, signal: AbortSignal): Promise<TurnOutcome> {
    const conversationScope = this.#config.bindingScope === "conversation";
    // What the turn goes back to when it ends, unless variables outlive
    // turns: a new turn starts from it, a resumed turn's checkpoint saved it.
    const base = executorState ? this.#baseBindings : this.#bindings;
    // Unless variables outlive the turn, the ids of the sub-agents it starts
    // go with them at its end, and so do the sub-agents.
    const childrenBefore = conversationScope ? undefined : new Set(this.#children);
    const before = this.#messages;
    // Filled as the model answers, so a turn that never ends still has its usage.
    const turnUsage: UsageEntry[] = [];
    const progress: TurnProgress = {
      messages: before,
      bindings: this.#bindings,
      evaluating: false,
    };
    let savedLength = before.length;

    let run: ExecutorResult;
    try {
      run = await Telemetry.span(
        "agent.message",
        { agent: this.agent.name, message: before.at(-1)?.content },
        async () => {
          const result = await runExecutor({
            agent: this.agent as Agent<unknown>,
            messages: before,
            config: this.#config,
            sandbox: this.#sandbox,
            bindings: this.#bindings,
            executorState,
            signal,
            turnUsage,
            progress,
            checkpoint: this.#stepPersistence
              ? async (checkpoint) => {
                  await this.#save({
                    conversationState: {
                      messages: checkpoint.messages.slice(1),
                      bindings: checkpoint.bindings,
                      baseBindings: base,
                      executorState: checkpoint.executorState,
                    },
                    usage: this.#persistedUsage(checkpoint.turnUsage),
                  });
                  savedLength = checkpoint.messages.length;
                }
              : undefined,
          });
          const assistantCount = (messages: readonly Message[]) =>
            messages.filter((entry) => entry.role === "assistant").length;
          return [
            result,
            {
              iterations: assistantCount(result.messages) - assistantCount(before),
              status: result.outcome.status,
              result:
                result.outcome.status === "ok" ? result.outcome.result : result.outcome.reason,
              bindings: result.bindings,
            },
          ];
        },
      );
    } catch (error) {
      // A recovery given up on leaves the turn running, for a later one.
      if (this.#mode === "recover" && this.#lifetime.signal.aborted) {
        this.#usage = this.#persistedUsage(turnUsage, savedLength);
        await this.#save({ usage: this.#usage }).catch(() => {});
        throw error;
      }
      this.#bindings = conversationScope ? progress.bindings : base;
      this.#usage = this.#persistedUsage(turnUsage, progress.messages.length);
      const note = !signal.aborted
        ? REQUEST_INTERRUPTED
        : progress.evaluating
          ? CODE_CANCELLED
          : REQUEST_CANCELLED;
      await this.#closeTurn(progress.messages, note);
      throw error;
    } finally {
      if (childrenBefore) {
        for (const child of this.#children) if (!childrenBefore.has(child)) child.kill();
      }
    }

    this.#messages = run.messages;
    this.#bindings = conversationScope ? run.bindings : base;
    this.#usage = this.#persistedUsage(run.turnUsage);
    await this.#save({
      conversationState: this.#conversationState(),
      status: "idle",
      usage: this.#usage,
    });

    return run.outcome;
  }

  // The step is saved once, after it ran, and never as running: recovery
  // would finish a running row through the model loop, which a conversation
  // driven by an outside model does not have. There are no turns here
  // either, so variables live on unless the scope is "iteration". A step
  // that cannot be saved is answered as an error and forgotten, so the
  // conversation on record and the one in memory stay the same; only its
  // usage entry is kept, since the code ran.
  async #handleEval(code: string, options: EvalOptions, signal: AbortSignal): Promise<EvalResult> {
    const refusal = this.#evalRefusal(code, options);
    if (refusal !== undefined) return { status: "error", text: refusal };

    // The evaluation is counted with the check, so a burst cannot run more
    // than maxEvals, and one its caller gives up on still counts.
    const violations = await this.#enforceRateLimit(this.#rateLimit.rules, { evals: 1 });
    if (violations) return { status: "cancel", reason: "rate_limited", violations };

    const excluded = options.excludeTools ?? [];
    let outcome: EvalOutcome;
    try {
      outcome = await this.#inAgentScope(
        () =>
          runEval({
            agent: this.agent as Agent<unknown>,
            code,
            config: this.#config,
            sandbox: this.#sandbox,
            bindings: this.#bindings,
            action: "eval_and_continue",
            signal,
          }),
        {
          excludedTools:
            typeof excluded === "function" ? this.agent.tools.filter(excluded) : excluded,
        },
      );
    } catch (error) {
      // The caller gave up or the agent was killed. The code may have run, so
      // the evaluation counts, and the step is over.
      this.#usage = this.#usage && [
        ...this.#usage,
        { at: Date.now(), evals: 1, messageIndex: null },
      ];
      await this.#save({ status: "idle", usage: this.#usage }).catch(() => {});
      throw error;
    }

    let result: EvalResult;
    let bindings = this.#bindings;
    if (outcome.ok) {
      bindings = this.#config.bindingScope === "iteration" ? undefined : outcome.bindings;
      const text = formatResult(
        outcome.value,
        bindings,
        this.#sandbox,
        this.#config.maxMessageLength,
      );
      result = { status: "ok", text };
    } else {
      result = {
        status: "error",
        text: truncateContent(outcome.error, this.#config.maxMessageLength),
      };
    }

    const previous = { messages: this.#messages, bindings: this.#bindings, usage: this.#usage };
    const [system, ...conversation] = this.#messages;
    const kept = [
      ...conversation,
      message("assistant", JSON.stringify({ action: "eval_and_continue", code })),
      message(result.status === "ok" ? "eval_result" : "error", result.text),
    ];
    // Usage entries point into the stored conversation, so dropping its
    // oldest messages moves them back, or off its start.
    const dropped = Math.max(0, kept.length - this.#evalHistory);
    this.#messages = [system as Message, ...kept.slice(dropped)];
    this.#bindings = bindings;
    const entry: UsageEntry = { at: Date.now(), evals: 1, messageIndex: this.#messages.length - 3 };
    this.#usage = previous.usage && [
      ...(dropped === 0 ? previous.usage : previous.usage.map((old) => shifted(old, dropped))),
      entry,
    ];

    try {
      await this.#save({
        conversationState: this.#conversationState(),
        status: "idle",
        usage: this.#usage,
      });
      return result;
    } catch {
      this.#messages = previous.messages;
      this.#bindings = previous.bindings;
      this.#usage = previous.usage && [...previous.usage, { ...entry, messageIndex: null }];
      // The limiter may have marked the row running; free that slot if the store answers again.
      await this.#save({ status: "idle" }).catch(() => {});
      return {
        status: "error",
        text: "The code ran, but the step could not be saved. Its effects stand; its variables were discarded and do not exist.",
      };
    }
  }

  #evalRefusal(code: string, options: EvalOptions): string | undefined {
    const name = this.agent.name;
    if (
      !this.agent.actionTypes.some(
        (type) => type === "eval_and_continue" || type === "eval_and_complete",
      )
    ) {
      return `${name} runs no code: its actionTypes allow no evaluation`;
    }
    if (options.requireAgent && options.requireAgent !== this.agent) {
      return `This call requires ${options.requireAgent.name}; the agent it reached is ${name}`;
    }
    if (options.requireSandbox && options.requireSandbox !== this.#sandbox) {
      return `This call requires the ${options.requireSandbox.language} sandbox; ${name} runs ${this.#sandbox.language}`;
    }
    if (typeof code !== "string" || !code.isWellFormed()) return "The code is not well-formed text";
    // The code is kept as a message of the conversation, so it is held to the same limit as any other.
    const size = byteLength(code);
    if (size > this.#config.maxMessageLength) {
      return `The code is ${size} bytes, over the ${this.#config.maxMessageLength} byte limit; send less at a time`;
    }
    return undefined;
  }

  async #enforceRateLimit(
    rules: readonly CompleteRule[],
    spend?: Spend,
  ): Promise<LimitName[] | undefined> {
    const { limiter } = this.#rateLimit;
    if (!limiter || rules.length === 0) return undefined;
    try {
      await limiter.enforce(this.id, rules, spend);
      return undefined;
    } catch (error) {
      if (!(error instanceof RateLimitExceededError)) throw error;
      Telemetry.emit(
        "rate_limit.exceeded",
        { systemTime: Date.now() },
        {
          agent: this.agent.name,
          agentId: this.id,
          identity: error.identity,
          policy: error.policy,
          usage: error.usage,
          violations: error.violations,
        },
      );
      return error.violations;
    }
  }

  // Persistence ----------------------------------------------------------------

  async #save(fields: Omit<StorePayload, "agentId">): Promise<void> {
    await this.#store?.save({ agentId: this.id, ...fields });
  }

  #conversationState(): ConversationState {
    return { messages: this.#messages.slice(1), bindings: this.#bindings, executorState: null };
  }

  // The executor indexes the list it was given, which starts with the system
  // prompt. The stored conversation drops that prompt, so stored entries
  // point one earlier, and an entry whose message is not among the first
  // `keptLength` of that list points nowhere.
  #persistedUsage(
    turnUsage: readonly UsageEntry[],
    keptLength = Number.POSITIVE_INFINITY,
  ): UsageEntry[] | undefined {
    if (!this.#usage) return undefined;
    return [
      ...this.#usage,
      ...turnUsage.map((entry) => ({
        ...entry,
        messageIndex:
          entry.messageIndex === null || entry.messageIndex >= keptLength
            ? null
            : entry.messageIndex - 1,
      })),
    ];
  }
}

function shifted(entry: UsageEntry, dropped: number): UsageEntry {
  if (entry.messageIndex === null) return entry;
  const messageIndex = entry.messageIndex - dropped;
  return { ...entry, messageIndex: messageIndex < 0 ? null : messageIndex };
}

async function recoveryOver(agentId: string, signal: AbortSignal | undefined): Promise<void> {
  for (let live = liveAgent(agentId); live?.recovering; live = liveAgent(agentId)) {
    await abortable(live.stopped, signal);
  }
}

function callSignal(options: CallOptions): AbortSignal | undefined {
  if (options.timeout === undefined) return options.signal;
  const timeout = AbortSignal.timeout(options.timeout);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}
