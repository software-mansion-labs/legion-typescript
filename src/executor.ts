import { abortable } from "./abort.js";
import type { ActionType, Agent, JsonSchema } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { formatResult, runEval } from "./eval.js";
import { schemaMismatch } from "./json-schema.js";
import { inspect, type Message, message, truncateContent } from "./messages.js";
import { generateObject, isConfigurationError } from "./model.js";
import type { Sandbox } from "./sandbox/sandbox.js";
import type { ExecutorState, UsageEntry } from "./store.js";
import { Telemetry } from "./telemetry.js";

export type TurnOutcome =
  | { status: "ok"; result: unknown }
  | { status: "cancel"; reason: "reached_max_iterations" | "reached_max_retries" };

export interface Checkpoint {
  messages: readonly Message[];
  bindings: unknown;
  executorState: ExecutorState;
  turnUsage: readonly UsageEntry[];
}

/**
 * How far a turn got, kept up to date as it goes: the conversation with the
 * steps it finished, and whether the code of its last assistant message is
 * being evaluated. A turn cut short is closed from it.
 */
export interface TurnProgress {
  messages: readonly Message[];
  bindings: unknown;
  evaluating: boolean;
}

export interface ExecutorRun {
  agent: Agent<unknown>;
  /** The conversation so far, system prompt and the current user message included. */
  messages: readonly Message[];
  config: AgentConfig;
  sandbox: Sandbox;
  bindings: unknown;
  /** A checkpoint to continue from, or `null` for a new turn. */
  executorState: ExecutorState | null;
  /** Called after every evaluation result and recoverable error. A failure fails the turn. */
  checkpoint?: (checkpoint: Checkpoint) => Promise<void>;
  signal?: AbortSignal;
  /** Where the usage entries of the turn's model requests go as they arrive. Default: a new list. */
  turnUsage?: UsageEntry[];
  /** Where the turn's progress goes as it is made. */
  progress?: TurnProgress;
}

export interface ExecutorResult {
  outcome: TurnOutcome;
  messages: readonly Message[];
  bindings: unknown;
  /**
   * One entry per model request, in order. `messageIndex` is the position in
   * `messages` of the assistant message the request produced.
   */
  turnUsage: readonly UsageEntry[];
}

interface Action {
  action?: unknown;
  code?: unknown;
  result?: unknown;
}

const ACTION_DESCRIPTIONS: Record<ActionType, string> = {
  eval_and_continue:
    "Execute code and continue the turn. Use when you need the result before deciding the next step.",
  eval_and_complete:
    "Finish the turn with the code's result. Use when the final answer comes from executing code.",
  return:
    'Finish the turn with a result and no code execution. Only use when the task is fully done - not to report in-progress work, ask the user something, or bail out of execution errors (fix the code and re-run instead). The result is a final answer, not a chat message: never return a status like "starting" or "working on it" - do the work first.',
  done: "Finish the turn with no result to return. This ends your run - nothing executes after it, so only use it when everything you were asked to do is fully done. Never announce upcoming work and then pick this action; do the work first (eval_and_continue).",
};

const PLAIN_TEXT_RETURN =
  "Finish the turn with your final answer and no code execution. The result is plain text shown to the user - never wrap it in JSON. " +
  "Only use when the task is fully done - not to report in-progress work, ask the user something, or bail out of execution errors (fix the code and re-run instead). " +
  'The result is a final answer, not a chat message: never return a status like "starting" or "working on it" - do the work first.';

/** The schema of the object the model answers each step with. */
export function actionSchema(agent: Agent<unknown>, sandbox: Sandbox): JsonSchema {
  const plainText = agent.outputSchema.type === "string";
  const descriptions = agent.actionTypes
    .map((type) => {
      const description =
        type === "return" && plainText ? PLAIN_TEXT_RETURN : ACTION_DESCRIPTIONS[type];
      return `- "${type}": ${description}`;
    })
    .join("\n");

  return {
    type: "object",
    required: ["action", "code", "result"],
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: [...agent.actionTypes],
        description: `The action to take:\n${descriptions}`,
      },
      code: {
        type: "string",
        description: `${sandbox.language} code to execute. Required for eval_* actions. Empty string otherwise.`,
      },
      result: closeObjects(agent.outputSchema),
    },
  };
}

// Strict structured output requires `additionalProperties: false` on every
// object in the schema tree. Added here so nobody has to write it.
function closeObjects(schema: unknown): unknown {
  if (typeof schema !== "object" || schema === null) return schema;
  const node = schema as Record<string, unknown>;
  if (node.type === "object" && typeof node.properties === "object" && node.properties !== null) {
    return {
      ...node,
      properties: Object.fromEntries(
        Object.entries(node.properties).map(([key, value]) => [key, closeObjects(value)]),
      ),
      additionalProperties: false,
    };
  }
  if (node.type === "array" && "items" in node) return { ...node, items: closeObjects(node.items) };
  return schema;
}

/**
 * Drives the model loop for one turn: asks the model for an action, runs the
 * code it wrote, feeds the result back, and repeats until the model finishes
 * or a limit cancels the turn.
 */
export async function runExecutor(run: ExecutorRun): Promise<ExecutorResult> {
  const { agent, config, sandbox } = run;
  const schema = actionSchema(agent, sandbox);

  let messages = run.messages;
  let bindings = run.bindings;
  let iteration = run.executorState?.iteration ?? 0;
  let retries = run.executorState?.retries ?? 0;
  const turnUsage = run.turnUsage ?? [];
  const progress = run.progress ?? { messages, bindings, evaluating: false };
  const append = (entry: Message) => {
    messages = [...messages, entry];
    progress.messages = messages;
  };

  const finished = (outcome: TurnOutcome): ExecutorResult => ({
    outcome,
    messages,
    bindings,
    turnUsage,
  });

  if (run.executorState?.phase === "completing") return finished({ status: "ok", result: null });

  for (;;) {
    if (iteration >= config.maxIterations) {
      return finished({ status: "cancel", reason: "reached_max_iterations" });
    }

    const outcome = await Telemetry.span(
      "iteration",
      { agent: agent.name, iteration },
      async (): Promise<[TurnOutcome | undefined, { action: unknown }]> => {
        const answer = await askModel();
        if ("error" in answer) return [await failed(answer.error), { action: null }];

        const { action } = answer;
        if (typeof action.action !== "string") {
          return [
            await failed(`Response missing required 'action' field, got: ${inspect(action)}`),
            { action: null },
          ];
        }
        if (!agent.actionTypes.includes(action.action as ActionType)) {
          return [
            await failed(
              `Action ${JSON.stringify(action.action)} is not allowed for ${agent.name}. ` +
                `Allowed: ${agent.actionTypes.join(", ")}`,
            ),
            { action: null },
          ];
        }
        return [await act(action), { action: action.action }];
      },
    );

    if (outcome) return finished(outcome);
  }

  async function askModel(): Promise<{ action: Action } | { error: string }> {
    const messageCount = messages.length;
    return Telemetry.span(
      "llm.request",
      { agent: agent.name, model: config.model, messageCount, iteration },
      async (): Promise<[{ action: Action } | { error: string }, Record<string, unknown>]> => {
        const timeout = Number.isFinite(config.thinkingTimeout)
          ? [AbortSignal.timeout(config.thinkingTimeout)]
          : [];
        const signal = AbortSignal.any([...(run.signal ? [run.signal] : []), ...timeout]);

        let response: Awaited<ReturnType<typeof generateObject>>;
        try {
          response = await abortable(
            generateObject(config.model, { messages, schema, signal }),
            signal,
          );
        } catch (error) {
          // The turn itself was stopped: that is not the model failing.
          if (run.signal?.aborted) throw run.signal.reason;
          // Asking again cannot fix the application's setup, so the turn fails with the cause.
          if (isConfigurationError(error)) throw error;
          const reason = error instanceof Error ? error.message : inspect(error);
          return [{ error: `LLM request failed: ${reason}` }, { error }];
        }

        const usage: UsageEntry = {
          ...plainUsage(response.usage),
          at: Date.now(),
          messageIndex: null,
        };
        turnUsage.push(usage);

        const object = response.object;
        if (typeof object !== "object" || object === null || Array.isArray(object)) {
          // No message is stored for this request: its slot goes to the
          // retry prompt, or stays empty when retries run out.
          const reason = "LLM response contained no structured object";
          return [{ error: `LLM response object invalid: ${reason}` }, { error: reason, usage }];
        }

        usage.messageIndex = messageCount;
        append(message("assistant", JSON.stringify(object)));
        return [{ action: object as Action }, { object, usage }];
      },
    );
  }

  async function act(action: Action): Promise<TurnOutcome | undefined> {
    if (action.action === "return") return { status: "ok", result: action.result ?? null };
    if (action.action === "done") return { status: "ok", result: null };

    if (typeof action.code !== "string" || action.code === "") {
      return failed(`Unexpected action: ${inspect(action)}`);
    }

    // Flags the request whose action ran code: this is what `maxEvals`
    // counts. Set before the run so a failed evaluation counts too.
    const request = turnUsage.at(-1);
    if (request) request.evals = 1;

    progress.evaluating = true;
    const evaluation = await runEval({
      agent,
      code: action.code,
      config,
      sandbox,
      bindings,
      action: action.action as string,
      signal: run.signal,
    });
    progress.evaluating = false;
    if (!evaluation.ok) return failed(evaluation.error);

    bindings = config.bindingScope === "iteration" ? undefined : evaluation.bindings;
    progress.bindings = bindings;
    append(
      message(
        "eval_result",
        formatResult(evaluation.value, bindings, sandbox, config.maxMessageLength),
      ),
    );

    if (action.action === "eval_and_complete") {
      // Null is the result of a turn that has none, as `done` ends one. An
      // agent whose result is a string answers in text, so a value its code
      // returned is written as JSON.
      const value = evaluation.value ?? null;
      const result =
        agent.outputSchema.type === "string" && value !== null && typeof value !== "string"
          ? JSON.stringify(value)
          : value;
      const mismatch = result === null ? undefined : schemaMismatch(result, agent.outputSchema);
      if (mismatch !== undefined) {
        return failed(
          `The code ran and what it did stands, but the turn cannot end with its result: ${mismatch}. ` +
            "Finish with a result that matches the output schema, without repeating what the code already did.",
        );
      }
      await checkpoint({ phase: "completing", iteration, retries: 0 });
      return { status: "ok", result };
    }

    iteration += 1;
    retries = 0;
    await checkpoint({ phase: "awaiting_llm", iteration, retries });
    return undefined;
  }

  async function failed(error: string): Promise<TurnOutcome | undefined> {
    if (retries >= config.maxRetries) return { status: "cancel", reason: "reached_max_retries" };

    const text = truncateContent(error, config.maxMessageLength);
    append(
      message("error", `Code execution failed:\n\n${text}\n\nPlease fix the error and try again.`),
    );
    retries += 1;
    await checkpoint({ phase: "awaiting_llm", iteration, retries });
    return undefined;
  }

  async function checkpoint(executorState: ExecutorState): Promise<void> {
    await run.checkpoint?.({
      messages,
      bindings,
      executorState,
      turnUsage: turnUsage.map((entry) => ({ ...entry })),
    });
  }
}

// Usage as plain JSON: providers report nested objects and undefined counts.
function plainUsage(usage: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return usage ? (JSON.parse(JSON.stringify(usage)) as Record<string, unknown>) : {};
}
