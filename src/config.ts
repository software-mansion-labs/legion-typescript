import type { EvalGuard } from "./eval-guard.js";
import type { ModelReference } from "./model.js";
import type { Policy, RateLimiter } from "./rate-limiter.js";
import type { Sandbox } from "./sandbox/sandbox.js";
import type { Store } from "./store.js";

export type BindingScope = "iteration" | "turn" | "conversation";
export type ToolDocs = "inline" | "on_demand";

/**
 * Settings of one agent. Each has a default, can be set for every agent with
 * `configure`, per agent in `defineAgent`, and per start in the options of
 * `start` and `execute`; the later one wins. Limits take `Infinity` to
 * disable them.
 */
export interface AgentConfig {
  /**
   * A `provider:model` string resolved through the AI SDK provider package
   * of that name, an AI SDK language model, or a function that answers the
   * request itself. Default `"openai:gpt-5.6-luna"`.
   */
  model: ModelReference;
  /** Runs the code the agent writes. Default: the JavaScript sandbox, `javascriptSandbox`. */
  sandbox: Sandbox | undefined;
  /** Successful execution steps per turn, at least 1. Default 10. */
  maxIterations: number;
  /** Consecutive failures before a turn gives up. Default 3. */
  maxRetries: number;
  /** Milliseconds one evaluation may take, tool calls included. Default 60 000. */
  sandboxTimeout: number;
  /** Bytes one evaluation may allocate. Default 256 000 000. */
  sandboxMaxMemory: number;
  /** Tool calls one evaluation may make; later ones fail without reaching the tool. Default 1 000. */
  maxToolCalls: number;
  /** Milliseconds one model request may take before it is aborted and retried. Default 300 000. */
  thinkingTimeout: number;
  /** Vets generated code before it runs. Default: none. */
  evalGuard: EvalGuard | undefined;
  /**
   * How long variables live: `"iteration"` resets them after every
   * evaluation, `"turn"` (default) keeps them until the turn ends,
   * `"conversation"` keeps them across turns.
   */
  bindingScope: BindingScope;
  /** Bytes of one message kept in the conversation; longer text is truncated. Default 40 000. */
  maxMessageLength: number;
  /** Bytes the variables an evaluation leaves behind may take as JSON. Default 10 000 000. */
  maxBindingsBytes: number;
  /** Milliseconds without a call after which the agent stops. Default `Infinity`. */
  idleTimeout: number;
  /** Sub-agents this agent may run at once: long-lived ones, and `AgentTool` tasks under way. Default 10. */
  maxSubAgents: number;
  /** Milliseconds without a message after which a long-lived sub-agent stops. Default thirty minutes. */
  subAgentIdleTimeout: number;
  /**
   * `"inline"` embeds every tool's description in the system prompt,
   * `"on_demand"` lists tools by summary and leaves the rest to `Help`.
   * Default `"inline"`, or `"on_demand"` over MCP.
   */
  toolDocs: ToolDocs | undefined;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Defaults for every agent, plus what belongs to the application as a whole. */
export interface Configuration extends Partial<AgentConfig> {
  /** Persists every agent's conversation unless a start names another store. */
  store?: Store;
  /** Record model usage per request. Default `true`. */
  trackUsage?: boolean;
  /** The limiter and the policy that rules without one take. Rules belong to the call site. */
  rateLimit?: { limiter?: RateLimiter; defaultPolicy?: Policy };
  /** Where warnings go. Default `console`. */
  logger?: Logger;
  /**
   * Evaluations the process runs at once. Others wait for a slot, and the
   * wait counts against their `sandboxTimeout`. Each one can hold
   * `sandboxMaxMemory` in its guest and twice that in its worker, and the
   * evaluations its sub-agents run meanwhile share its slot, which stays
   * taken until the last of them ends and their tool calls return, past
   * their timeouts if need be: up to 1 + `maxSubAgents` +
   * `maxSubAgents`^2 sandboxes a slot when sub-agents delegate in turn. So
   * lower this where memory is tight. Default: the CPUs,
   * `os.availableParallelism()`.
   */
  maxConcurrentEvaluations?: number;
  /**
   * Of those, the evaluations one principal - the MCP server's `principal`
   * of a call - runs at once. Its others wait for one of its own to end, so
   * one caller cannot hold every slot while other callers' evaluations time
   * out. Calls without a principal, as without authentication, have no cap
   * of their own. Default: half of `maxConcurrentEvaluations`, at least 1.
   */
  maxEvaluationsPerPrincipal?: number;
}

export const DEFAULT_MODEL = "openai:gpt-5.6-luna";

export const DEFAULT_CONFIG: AgentConfig = {
  model: DEFAULT_MODEL,
  sandbox: undefined,
  maxIterations: 10,
  maxRetries: 3,
  sandboxTimeout: 60_000,
  sandboxMaxMemory: 256_000_000,
  maxToolCalls: 1_000,
  thinkingTimeout: 300_000,
  evalGuard: undefined,
  bindingScope: "turn",
  maxMessageLength: 40_000,
  maxBindingsBytes: 10_000_000,
  idleTimeout: Number.POSITIVE_INFINITY,
  maxSubAgents: 10,
  subAgentIdleTimeout: 30 * 60_000,
  toolDocs: undefined,
};

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

let configuration: Configuration = {};

/**
 * Sets the application-wide configuration, replacing the previous one.
 * Agents read it when they start.
 */
export function configure(next: Configuration): void {
  if (next.maxConcurrentEvaluations !== undefined) {
    checkLimit("maxConcurrentEvaluations", next.maxConcurrentEvaluations, 1);
  }
  if (next.maxEvaluationsPerPrincipal !== undefined) {
    checkLimit("maxEvaluationsPerPrincipal", next.maxEvaluationsPerPrincipal, 1);
  }
  configuration = { ...next };
}

export function currentConfiguration(): Readonly<Configuration> {
  return configuration;
}

export function logger(): Logger {
  return configuration.logger ?? console;
}

const POSITIVE_LIMITS = [
  "idleTimeout",
  "maxBindingsBytes",
  "maxMessageLength",
  "subAgentIdleTimeout",
  "sandboxTimeout",
  "sandboxMaxMemory",
  "maxToolCalls",
  "thinkingTimeout",
] as const;

/**
 * The config an agent runs with: defaults, then `configure`, then the agent's
 * own settings, then `overrides`. Throws on a limit that is not a positive
 * integer or `Infinity`.
 */
export function resolveConfig(
  agentConfig: Partial<AgentConfig>,
  overrides: Partial<AgentConfig> = {},
): AgentConfig {
  const merged = { ...DEFAULT_CONFIG };
  for (const layer of [configuration, agentConfig, overrides]) {
    for (const [key, value] of Object.entries(layer)) {
      if (CONFIG_KEYS.has(key) && value !== undefined) Object.assign(merged, { [key]: value });
    }
  }

  for (const key of POSITIVE_LIMITS) checkLimit(key, merged[key], 1);
  checkLimit("maxIterations", merged.maxIterations, 1);
  checkLimit("maxRetries", merged.maxRetries, 0);
  checkLimit("maxSubAgents", merged.maxSubAgents, 0);
  if (!["iteration", "turn", "conversation"].includes(merged.bindingScope)) {
    throw new TypeError(
      `expected bindingScope to be "iteration", "turn" or "conversation", got: ${String(merged.bindingScope)}`,
    );
  }
  if (merged.toolDocs !== undefined && !["inline", "on_demand"].includes(merged.toolDocs)) {
    throw new TypeError(
      `expected toolDocs to be "inline" or "on_demand", got: ${String(merged.toolDocs)}`,
    );
  }

  return merged;
}

function checkLimit(key: string, value: unknown, minimum: 0 | 1): void {
  if (value === Number.POSITIVE_INFINITY) return;
  if (typeof value === "number" && Number.isInteger(value) && value >= minimum) return;
  const expected = minimum === 0 ? "a non-negative integer" : "a positive integer";
  throw new RangeError(`expected ${key} to be ${expected} or Infinity, got: ${String(value)}`);
}

/** The keys of `options` that are agent settings, with the rest left behind. */
export function pickConfig(options: object): Partial<AgentConfig> {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (CONFIG_KEYS.has(key)) picked[key] = value;
  }
  return picked;
}

export function warnUnknownKeys(options: object, known: readonly string[]): void {
  const unknown = Object.keys(options).filter(
    (key) => !CONFIG_KEYS.has(key) && !known.includes(key),
  );
  if (unknown.length > 0) logger().warn(`Unknown Legion options: ${unknown.join(", ")}`);
}
