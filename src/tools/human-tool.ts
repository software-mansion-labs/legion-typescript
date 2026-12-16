import { abortable } from "../abort.js";
import { defineTool, type Tool } from "../tool.js";
import { currentScope } from "../vault.js";

export interface HumanToolOptions {
  /**
   * Puts the question in front of a person and resolves to their answer.
   * `signal` aborts when the evaluation is over or `timeout` passes: take the
   * question back then.
   */
  handler: (
    question: string,
    context: { agentId: string | undefined; signal: AbortSignal | undefined },
  ) => string | Promise<string>;
  /** Milliseconds to wait for an answer. Default: no limit of its own. */
  timeout?: number;
}

/**
 * A tool for asking a human a question mid-execution:
 *
 *     tools: [humanTool({ handler: (question) => chat.ask(question), timeout: 30_000 })]
 *
 * `HumanTool.ask` waits inside the code evaluation, so the agent's
 * `sandboxTimeout` (60 seconds by default) still applies and stops the
 * evaluation whatever this tool's own timeout says. Raise it, or set it to
 * `Infinity`, for agents that wait on humans.
 *
 * Left out when the agent is served over MCP, where the caller would write
 * what the application's handler reads as the agent's question.
 */
export function humanTool(options: HumanToolOptions): Tool {
  if (typeof options?.handler !== "function") {
    throw new TypeError("humanTool requires a handler: humanTool({ handler: (question) => ... })");
  }

  return defineTool({
    name: "HumanTool",
    mcp: false,
    summary: "Asks a human a question mid-execution and waits for the answer.",
    description: `\
HumanTool - asks a human a question mid-execution.

- \`await HumanTool.ask(question)\` - asks the question and waits until they respond. Resolves to the answer as a string.

Only works under \`eval_and_continue\` - the answer comes back to you as the eval result so you can act on it. Under \`eval_and_complete\` the turn would end the moment this code returns and the answer would be discarded, so \`ask\` throws there.`,
    functions: {
      async ask(question: string): Promise<string> {
        if (typeof question !== "string")
          throw new TypeError("HumanTool.ask takes the question as a string");

        const scope = currentScope();
        if (scope.agent?.currentAction === "eval_and_complete") {
          throw new Error(
            "HumanTool.ask must run under eval_and_continue: with eval_and_complete " +
              "the turn ends when this code returns and the human's answer is discarded. " +
              "Re-run this code with action eval_and_continue, then act on the answer.",
          );
        }

        if (options.timeout === undefined) {
          return abortable(
            Promise.resolve().then(() =>
              options.handler(question, { agentId: scope.agent?.agentId, signal: scope.signal }),
            ),
            scope.signal,
          );
        }

        const expiry = new AbortController();
        const timer = setTimeout(
          () =>
            expiry.abort(
              new Error(`timed out waiting for human response after ${options.timeout}ms`),
            ),
          options.timeout,
        );
        const signal = scope.signal
          ? AbortSignal.any([scope.signal, expiry.signal])
          : expiry.signal;
        try {
          return await abortable(
            Promise.resolve().then(() =>
              options.handler(question, { agentId: scope.agent?.agentId, signal }),
            ),
            signal,
          );
        } finally {
          clearTimeout(timer);
        }
      },
    },
  });
}
