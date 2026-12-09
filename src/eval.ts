import type { Agent } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { guardRefusal } from "./eval-guard.js";
import { inEvaluationSlot } from "./evaluation-slots.js";
import { sandboxTools } from "./help.js";
import { byteLength, inspect, truncateContent } from "./messages.js";
import type { EvalOutcome, Sandbox } from "./sandbox/sandbox.js";
import { Telemetry } from "./telemetry.js";
import { currentScope, runInScope } from "./vault.js";

export type EvalConfig = Pick<
  AgentConfig,
  | "sandboxTimeout"
  | "sandboxMaxMemory"
  | "evalGuard"
  | "bindingScope"
  | "maxBindingsBytes"
  | "maxMessageLength"
  | "thinkingTimeout"
>;

export interface EvalRun {
  agent: Agent<unknown>;
  code: string;
  config: EvalConfig;
  sandbox: Sandbox;
  bindings: unknown;
  /** The action the code runs under, for tools that behave differently when the turn ends with it. */
  action: string;
  /** Aborting it stops the evaluation and rejects. */
  signal?: AbortSignal;
}

/**
 * Evaluates a piece of generated code on behalf of an agent: the single
 * entry point through which the executor loop, `eval` and MCP run code.
 *
 * In order: the sandbox's static check, the eval guard, the evaluation under
 * the configured limits, and a size check of the variables it leaves behind.
 * Any of them failing is an error the agent reads; the previous variables
 * stand in that case, and the sub-agents the evaluation started are stopped.
 */
export function runEval(run: EvalRun): Promise<EvalOutcome> {
  const { agent, code, config, sandbox } = run;
  const scope = currentScope();
  const tools = sandboxTools(agent, scope.agent?.excludedTools);

  return Telemetry.span("sandbox.eval", { agent: agent.name, code }, async () => {
    const parent = scope.agent?.runningAgent;
    const childrenBefore = new Set(parent?.children);
    let outcome: EvalOutcome | undefined;
    try {
      outcome = await evaluate();
    } finally {
      // The ids of the sub-agents a failed evaluation started went with its
      // variables, so nothing could reach those sub-agents again.
      if (!outcome?.ok) {
        for (const child of parent?.children ?? []) if (!childrenBefore.has(child)) child.kill();
      }
    }
    return [
      outcome,
      outcome.ok
        ? { success: true, result: outcome.value }
        : { success: false, error: outcome.error },
    ];
  });

  async function evaluate(): Promise<EvalOutcome> {
    const invalid = sandbox.check(code);
    if (invalid !== undefined) return { ok: false, error: invalid };

    const refusal = await guardRefusal(
      config.evalGuard,
      code,
      { agent, agentId: scope.agent?.agentId, tools },
      { signal: run.signal, timeout: config.thinkingTimeout },
    );
    if (refusal !== undefined) return { ok: false, error: refusal };

    // Tools see this evaluation's signal, so whatever they started is told
    // to stop once the evaluation is over, however it ended.
    const evaluation = new AbortController();
    const stop = () => evaluation.abort(run.signal?.reason);
    run.signal?.addEventListener("abort", stop, { once: true });

    let outcome: EvalOutcome | undefined;
    try {
      outcome = await inEvaluationSlot(
        run.signal,
        config.sandboxTimeout,
        (timeout) =>
          runInScope(
            {
              values: scope.values,
              agent: scope.agent && { ...scope.agent, currentAction: run.action },
              signal: evaluation.signal,
            },
            () =>
              sandbox.execute({
                code,
                tools,
                references: tools.flatMap((tool) => tool.references),
                bindings: run.bindings,
                timeout,
                maxMemory: config.sandboxMaxMemory,
                signal: run.signal,
              }),
          ),
        scope.agent,
      );
    } finally {
      run.signal?.removeEventListener("abort", stop);
      evaluation.abort(new Error("the evaluation is over"));
    }

    if (!outcome) {
      return {
        ok: false,
        error: `evaluation timed out after ${config.sandboxTimeout} ms waiting for the host, which runs as many evaluations as it may; it did not run, so try again`,
      };
    }
    if (!outcome.ok) return outcome;

    // "iteration" drops the variables after every execution, so their size never matters.
    if (config.bindingScope !== "iteration" && Number.isFinite(config.maxBindingsBytes)) {
      const size = byteLength(JSON.stringify(outcome.bindings ?? null));
      if (size > config.maxBindingsBytes) {
        return {
          ok: false,
          error:
            `variables would take ${size} bytes, over the ${config.maxBindingsBytes} byte limit; ` +
            "the result was discarded, keep less in variables",
        };
      }
    }

    return outcome;
  }
}

/** A successful evaluation as the text the model reads back: the value, and the variables now in scope. */
export function formatResult(
  value: unknown,
  bindings: unknown,
  sandbox: Sandbox,
  maxMessageLength: number,
): string {
  const inspected = truncateContent(inspect(value), maxMessageLength);
  const base = `Code executed successfully. Result:\n\`\`\`\n${inspected}\n\`\`\`\n`;

  const names = sandbox.bindingNames(bindings);
  if (names.length === 0) return base;

  const variables = truncateContent(
    names.map((name) => `\`${name}\``).join(", "),
    maxMessageLength,
  );
  return `${base}\nAvailable variables: ${variables}`;
}
