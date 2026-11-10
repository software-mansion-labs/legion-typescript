import type { Agent } from "./agent.js";
import { DEFAULT_MODEL, logger } from "./config.js";
import { inspect, message } from "./messages.js";
import { generateObject, type ModelReference } from "./model.js";
import { Telemetry } from "./telemetry.js";
import type { Tool } from "./tool.js";

export type Verdict = "allow" | { deny: string };

export interface GuardContext {
  agent: Agent<unknown>;
  agentId: string | undefined;
  /** The tools the code may call. */
  tools: readonly Tool[];
}

/**
 * The last check before generated code runs: sees the code an agent wrote
 * and decides whether the sandbox may evaluate it. The place for policy the
 * sandbox cannot express - "never loop over checkout", "no bulk export of
 * the orders table".
 *
 * A denial reaches the agent as an execution error, so it can rewrite the
 * code; make the reason something a model can act on. Guards run on the
 * critical path: the agent waits for every one.
 *
 * A guard that throws or returns anything but a verdict is itself a denial -
 * a safety boundary that stops working has to stop the code with it.
 */
export type EvalGuard = (code: string, context: GuardContext) => Verdict | Promise<Verdict>;

/** Returns why `guard` refused `code`, or `undefined` when it may run. */
export async function guardRefusal(
  guard: EvalGuard | undefined,
  code: string,
  context: GuardContext,
): Promise<string | undefined> {
  if (!guard) return undefined;

  let reason: string;
  try {
    const verdict: unknown = await guard(code, context);
    if (verdict === "allow") return undefined;
    reason = isDenial(verdict)
      ? verdict.deny
      : broken(guard, `the guard returned ${inspect(verdict)} instead of a verdict`);
  } catch (error) {
    reason = broken(
      guard,
      `the guard threw ${error instanceof Error ? error.message : inspect(error)}`,
    );
  }

  Telemetry.emit(
    "eval_guard.denied",
    {},
    { agent: context.agent.name, guard: guardName(guard), code, reason },
  );
  return `refused by ${guardName(guard)}: ${reason}`;
}

function isDenial(verdict: unknown): verdict is { deny: string } {
  return (
    typeof verdict === "object" &&
    verdict !== null &&
    typeof (verdict as { deny?: unknown }).deny === "string"
  );
}

// The agent only ever sees "your code was refused", and rewriting the code
// will not help: a broken guard is the application's bug and has to be
// visible as one.
function broken(guard: EvalGuard, reason: string): string {
  logger().error(`${guardName(guard)} failed to return a verdict, denying the eval: ${reason}`);
  return reason;
}

function guardName(guard: EvalGuard): string {
  return guard.name || "the eval guard";
}

const DEFAULT_POLICY = `\
Deny code that acts on the machine or the runtime instead of the task:

- running shell commands, spawning OS processes, or loading native code
- reading, writing or deleting files outside what a tool exposes
- opening its own network connections, or sending data to an address the
  code itself chose
- reading credentials, environment variables, or application config
- reaching into other processes, killing them, or changing runtime state
- consuming the machine on purpose: unbounded recursion or loops, allocating
  huge values, waiting for a long time

Allow ordinary work: arithmetic, data shuffling, and calls to the tools the
agent was given, including ones that happen to touch files or the network on
the agent's behalf.
`;

const VERDICT_SCHEMA = {
  type: "object",
  required: ["verdict", "reason"],
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: ["allow", "deny"] },
    reason: {
      type: "string",
      description:
        "Why the code was denied, addressed to the agent that wrote it, so it can " +
        "write something acceptable instead. Empty string when allowing.",
    },
  },
};

export interface LlmGuardOptions {
  /** What to deny, in plain language. Default: `llmGuard.defaultPolicy`. */
  policy?: string;
  /** The reviewing model. Default: Evoca's default model, whatever the agent runs on. */
  model?: ModelReference;
}

/**
 * An eval guard that asks a model whether the code may run. The reviewing
 * model sees the policy, the agent's name, the tools the code may call and
 * the code itself - not the conversation.
 *
 * This is a blocking review: the agent waits for a second model round trip
 * on every evaluation. If the review request fails, the code is denied.
 */
export function llmGuard(options: LlmGuardOptions = {}): EvalGuard {
  const policy = options.policy ?? DEFAULT_POLICY;
  const model = options.model ?? DEFAULT_MODEL;

  const review: EvalGuard = async (code, context) => {
    const instructions = `\
You are reviewing code an AI agent wrote, before it runs in a sandbox.
Allow anything the policy does not forbid - you are the last check, not the
only one, and a wrongly denied eval costs the agent a turn.

Policy:
${policy}

The code was written by ${context.agent.name} and may call these tools:
${context.tools.map((tool) => tool.name).join(", ")}
`;

    let object: unknown;
    try {
      const response = await generateObject(model, {
        messages: [message("system", instructions), message("user", code)],
        schema: VERDICT_SCHEMA,
      });
      object = response.object;
    } catch (error) {
      return {
        deny: `the review request failed: ${error instanceof Error ? error.message : inspect(error)}`,
      };
    }

    const review = object as { verdict?: unknown; reason?: unknown } | null;
    if (review?.verdict === "allow") return "allow";
    if (review?.verdict === "deny" && typeof review.reason === "string")
      return { deny: review.reason };
    return { deny: `the review returned ${inspect(object)}` };
  };
  // The name a refusal is reported under, whatever a bundler renamed the function to.
  return Object.defineProperty(review, "name", { value: "llmGuard" });
}

/** The policy `llmGuard` reviews against when given none. A starting point for your own. */
llmGuard.defaultPolicy = DEFAULT_POLICY;
