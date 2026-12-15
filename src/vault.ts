import { AsyncLocalStorage } from "node:async_hooks";
import type { Agent } from "./agent.js";
import type { ResolvedRateLimit } from "./rate-limiter.js";
import type { RunningAgent } from "./running-agent.js";
import type { Sandbox } from "./sandbox/sandbox.js";
import type { Store } from "./store.js";
import type { Tool } from "./tool.js";

/** What Legion knows about the agent the current code runs for. */
export interface AgentScope {
  readonly agentId: string;
  readonly parentAgentId: string | undefined;
  readonly agent: Agent<unknown>;
  readonly runningAgent: RunningAgent<unknown>;
  readonly sandbox: Sandbox;
  readonly store: Store | undefined;
  readonly rateLimit: ResolvedRateLimit;
  readonly maxSubAgents: number;
  readonly subAgentIdleTimeout: number;
  readonly excludedTools: readonly Tool[];
  /** The action whose code is being evaluated, when one is. */
  readonly currentAction: string | undefined;
}

export interface Scope {
  readonly values: Readonly<Record<string, unknown>>;
  readonly agent?: AgentScope;
  /** Aborts when the innermost turn or evaluation around the current code is stopped. */
  readonly signal?: AbortSignal;
}

const storage = new AsyncLocalStorage<Scope>();

const EMPTY: Scope = { values: {} };

export function currentScope(): Scope {
  return storage.getStore() ?? EMPTY;
}

export function runInScope<Result>(scope: Scope, callback: () => Result): Result {
  return storage.run(scope, callback);
}

/** Keys Legion answers itself; values given under them are ignored. */
const RESERVED_KEYS = ["agentId", "parentAgentId"] as const;

export function withoutReservedKeys(
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const kept = { ...values };
  for (const key of RESERVED_KEYS) delete kept[key];
  return kept;
}

function lookup(key: string): { found: boolean; value: unknown } {
  const scope = currentScope();
  if (key === "agentId") return { found: scope.agent !== undefined, value: scope.agent?.agentId };
  if (key === "parentAgentId") {
    const value = scope.agent?.parentAgentId;
    return { found: value !== undefined, value };
  }
  return { found: Object.hasOwn(scope.values, key), value: scope.values[key] };
}

/**
 * Per-request values that tools can read and generated code cannot.
 *
 * Values live in the async context: a run inside `Vault.run` - `execute`,
 * its evaluations, sub-agents, parallel runs - reads the same ones, and
 * concurrent requests never see each other's. A started agent outlives the
 * request that started it, so each of its calls reads the values of the
 * context the call was made in, under the agent's own `vault` and with the
 * call's `vault` on top. Generated code runs in a sandbox with no access to
 * it, so it cannot act as someone else or read a credential kept here.
 *
 * Inside an agent, `"agentId"` and `"parentAgentId"` are answered by Legion.
 */
export const Vault = {
  /** Runs `callback` with `values` added to the vault, on top of the ones already there. */
  run<Result>(values: Readonly<Record<string, unknown>>, callback: () => Result): Result {
    const scope = currentScope();
    return storage.run(
      { ...scope, values: { ...scope.values, ...withoutReservedKeys(values) } },
      callback,
    );
  },

  /** The value under `key`, or `undefined`. */
  get<Value = unknown>(key: string): Value | undefined {
    return lookup(key).value as Value | undefined;
  },

  /** The value under `key`. Throws when the vault has none. */
  fetch<Value = unknown>(key: string): Value {
    const { found, value } = lookup(key);
    if (!found) throw new Error(`Vault has no value for ${JSON.stringify(key)}`);
    return value as Value;
  },

  has(key: string): boolean {
    return lookup(key).found;
  },

  /**
   * The signal of the turn or evaluation the current code runs in. A tool
   * passes it on to whatever it awaits, so work stops when the evaluation is
   * killed at its timeout.
   */
  signal(): AbortSignal | undefined {
    return currentScope().signal;
  },
};
