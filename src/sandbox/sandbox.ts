/** A tool as a sandbox sees it: a name and the host functions behind it. */
export interface SandboxTool {
  readonly name: string;
  readonly functions: Readonly<Record<string, (...parameters: never[]) => unknown>>;
}

/** A host object generated code can name and pass to a tool, but not call. */
export interface SandboxReference {
  readonly name: string;
}

export interface EvalRequest {
  code: string;
  /** Tools the code may call. They are the only way out of the sandbox. */
  tools: readonly SandboxTool[];
  /**
   * Host objects the code may pass to tools by name, such as sub-agents. A
   * tool's name stands for the tool unless one of these has that name.
   */
  references: readonly SandboxReference[];
  /** State left by an earlier evaluation, or `undefined` for a fresh one. */
  bindings: unknown;
  /** Milliseconds, or `Infinity`. */
  timeout: number;
  /** Bytes, or `Infinity`. */
  maxMemory: number;
  /** Tool calls, or `Infinity`. A call past it fails in the code without reaching its tool. */
  maxToolCalls: number;
  /** Aborting stops the evaluation at once and rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * An evaluation ends in a value or in an error the agent reads and can fix,
 * so both are results. Only an abort rejects.
 */
export type EvalOutcome =
  | { ok: true; value: unknown; bindings: unknown }
  | { ok: false; error: string };

/**
 * Everything language-specific about running generated code: evaluation under
 * limits, how variables persist between evaluations, and the parts of the
 * system prompt that describe the language.
 *
 * `bindings` is opaque, JSON-serialisable state owned by the sandbox.
 * `undefined` always means a fresh state.
 */
export interface Sandbox {
  /** Language name shown to the model, e.g. `"JavaScript"`. */
  readonly language: string;
  /** Markdown bullet list of the language and sandbox rules. */
  readonly constraints: string;
  /** One line on how code calls tools. */
  readonly toolUsage: string;
  /** Markdown fence tag for code in this language. */
  readonly codeFence: string;
  /** Returns why `code` cannot run, before any guard or evaluation sees it. */
  check(code: string): string | undefined;
  /** Enforcing `timeout`, `maxMemory`, `maxToolCalls` and `signal` is the sandbox's job. */
  execute(request: EvalRequest): Promise<EvalOutcome>;
  /** Names of the variables in `bindings`, shown to the model after each evaluation. */
  bindingNames(bindings: unknown): string[];
}
