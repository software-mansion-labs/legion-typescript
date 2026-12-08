import {
  type CompleteRule,
  findViolations,
  type MeasuredUsage,
  type Policy,
  RateLimitExceededError,
  type RateLimiter,
  type Spend,
  spentEval,
  storeBackedLimits,
} from "./rate-limiter.js";
import { isRunning } from "./registry.js";
import type { PersistenceFrequency, Store, StorePayload } from "./store.js";

interface Row extends StorePayload {
  updatedAt: number;
}

interface Table {
  rows: Map<string, Row>;
  maxConversations: number;
}

const tables = new WeakMap<MemoryStore, Table>();

/**
 * A store that keeps conversations in this process. For tests, development
 * and single-process applications that do not need conversations to outlive
 * a restart.
 *
 * It keeps `maxConversations` (default 10 000): past that, saving one drops
 * the conversation saved longest ago whose agent is not running, along with
 * what `MemoryRateLimiter` counted for it.
 */
export class MemoryStore implements Store {
  readonly persistenceFrequency: PersistenceFrequency;

  constructor(
    options: { persistenceFrequency?: PersistenceFrequency; maxConversations?: number } = {},
  ) {
    this.persistenceFrequency = options.persistenceFrequency ?? "turn";
    const maxConversations = options.maxConversations ?? 10_000;
    if (!(maxConversations >= 1)) {
      throw new RangeError(`expected maxConversations to be at least 1, got: ${maxConversations}`);
    }
    tables.set(this, { rows: new Map(), maxConversations });
  }

  async get(agentId: string): Promise<StorePayload | undefined> {
    const row = rows(this).get(agentId);
    return row && payload(row);
  }

  async list(limit: number): Promise<StorePayload[]> {
    return [...rows(this).values()]
      .sort((first, second) => second.updatedAt - first.updatedAt)
      .slice(0, limit)
      .map(payload);
  }

  async save(update: StorePayload): Promise<void> {
    const existing = rows(this).get(update.agentId);
    const defined = Object.fromEntries(
      Object.entries(structuredClone(update)).filter(([, value]) => value !== undefined),
    );
    put(this, {
      status: "idle",
      usage: [],
      ...existing,
      ...defined,
      agentId: update.agentId,
      updatedAt: Date.now(),
    });
  }

  async claimRecovery(agentId: string): Promise<boolean> {
    const row = rows(this).get(agentId);
    if (row?.status !== "running") return false;
    put(this, { ...row, status: "idle", updatedAt: Date.now() });
    return true;
  }
}

function rows(store: MemoryStore): Map<string, Row> {
  return (tables.get(store) as Table).rows;
}

// Rows are kept in the order they were last written, so the first one not
// running is the one saved longest ago.
function put(store: MemoryStore, row: Row): void {
  const table = tables.get(store) as Table;
  table.rows.delete(row.agentId as string);
  table.rows.set(row.agentId as string, row);
  if (table.rows.size <= table.maxConversations) return;
  for (const [agentId] of table.rows) {
    if (agentId !== row.agentId && !isRunning(agentId)) {
      table.rows.delete(agentId);
      return;
    }
  }
}

function payload(row: Row): StorePayload {
  const { updatedAt: _updatedAt, ...kept } = row;
  return structuredClone(kept);
}

/**
 * A rate limiter for one process, counting what a `MemoryStore` records.
 *
 * An agent's rule identities are merged into one record, and a rule counts
 * every agent whose record contains its identity: `{ ip }` also matches an
 * agent recorded with `{ ip, tenant }`. `maxAgents` counts agents by their
 * start time; `maxTokens` and `maxEvals` sum the usage the store recorded
 * inside the window; `maxRunningAgents` counts agents that are mid-turn.
 * The last three read what the agent's store writes, so they need the agent
 * to be saved in this limiter's store.
 */
export class MemoryRateLimiter implements RateLimiter {
  readonly #store: MemoryStore;

  constructor(options: { store?: MemoryStore } = {}) {
    this.#store = options.store ?? new MemoryStore();
  }

  async enforce(agentId: string, rules: readonly CompleteRule[], spend: Spend = {}): Promise<void> {
    const table = rows(this.#store);
    const previous = table.get(agentId);
    const now = Date.now();

    const row: Row = {
      status: "idle",
      usage: [],
      startedAt: new Date(now),
      ...previous,
      agentId,
      rateLimitMetadata: Object.assign({}, ...rules.map((rule) => rule.identity)),
      updatedAt: previous?.updatedAt ?? now,
    };
    if (rules.some((rule) => rule.policy.maxRunningAgents !== undefined)) row.status = "running";
    put(this.#store, row);

    for (const rule of rules) {
      const usage = measure(table, rule.identity, rule.policy, now);
      const violations = findViolations(usage, rule.policy);
      if (violations.length > 0) {
        // A denied call counts for nothing: put back what was there.
        if (previous) put(this.#store, previous);
        else table.delete(agentId);
        throw new RateLimitExceededError(agentId, rule.identity, rule.policy, usage, violations);
      }
    }
    if (spend.evals && rules.some((rule) => rule.policy.maxEvals !== undefined)) {
      row.usage = [...(row.usage ?? []), spentEval(now)];
    }
  }

  checkStore(store: Store | undefined, trackUsage: boolean, rules: readonly CompleteRule[]): void {
    const limits = storeBackedLimits(rules);
    if (limits.length === 0) return;
    if (store !== this.#store) {
      throw new TypeError(
        `rate-limit rules with ${limits.join(", ")} need the agent to be saved in the limiter's store`,
      );
    }
    if (!trackUsage && limits.some((limit) => limit !== "maxRunningAgents")) {
      throw new TypeError(
        "rate-limit rules with maxTokens or maxEvals need usage tracking, which `trackUsage: false` turns off",
      );
    }
  }
}

function measure(
  table: ReadonlyMap<string, Row>,
  identity: Readonly<Record<string, unknown>>,
  policy: Policy,
  now: number,
): MeasuredUsage {
  const cutoff = now - policy.windowMs;
  const matching = [...table.values()].filter((row) => contains(row.rateLimitMetadata, identity));
  const sum = (key: "totalTokens" | "evals") =>
    matching
      .flatMap((row) => row.usage ?? [])
      .filter((entry) => entry.at >= cutoff)
      .reduce((total, entry) => total + (typeof entry[key] === "number" ? entry[key] : 0), 0);

  return {
    agents:
      policy.maxAgents === undefined
        ? undefined
        : matching.filter((row) => (row.startedAt?.getTime() ?? 0) >= cutoff).length,
    running:
      policy.maxRunningAgents === undefined
        ? undefined
        : matching.filter((row) => row.status === "running" && isRunning(row.agentId)).length,
    tokens: policy.maxTokens === undefined ? undefined : sum("totalTokens"),
    evals: policy.maxEvals === undefined ? undefined : sum("evals"),
  };
}

/** JSON containment, as Postgres's `@>` decides it for objects. */
function contains(record: unknown, expected: unknown): boolean {
  if (typeof expected !== "object" || expected === null) return record === expected;
  if (typeof record !== "object" || record === null) return false;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(record) &&
      expected.every((item) => record.some((candidate) => contains(candidate, item)))
    );
  }
  return Object.entries(expected).every(([key, value]) =>
    contains((record as Record<string, unknown>)[key], value),
  );
}
