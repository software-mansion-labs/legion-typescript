import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { logger } from "../config.js";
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
} from "../rate-limiter.js";
import { isRunning } from "../registry.js";
import type {
  AgentStatus,
  ConversationState,
  PersistenceFrequency,
  Store,
  StorePayload,
  UsageEntry,
} from "../store.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);

interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}

interface PooledConnection extends Queryable {
  /** Gives the connection back, or closes it when passed an error or `true`. */
  release(destroy?: Error | boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  off?(event: "error", listener: (error: Error) => void): unknown;
}

/** What Legion needs from a connection pool. A `pg.Pool` is one. */
export interface PostgresPool extends Queryable {
  connect(): Promise<PooledConnection>;
  /** A `pg.Pool`'s settings: a store checks that `max` is at least 2. */
  readonly options?: { readonly max?: number };
}

const DEFAULT_TABLE = "legion_agents";
const CURRENT_VERSION = 1;

function checkedTable(table: string | undefined): string {
  const name = table ?? DEFAULT_TABLE;
  if (!/^[a-z_][a-z0-9_]{0,50}$/.test(name)) {
    throw new TypeError(
      `a table name must be lowercase letters, digits and underscores, got: ${JSON.stringify(name)}`,
    );
  }
  return name;
}

export interface MigrationOptions {
  /** Default `"legion_agents"`. Must match the store's and the rate limiter's. */
  table?: string;
  /** The schema version to end at. `migrate` defaults to the latest, `rollback` to none. */
  version?: number;
}

/** The schema version `table` is at, `0` when it does not exist. */
export async function migratedVersion(
  pool: PostgresPool,
  options: MigrationOptions = {},
): Promise<number> {
  return readVersion(pool, checkedTable(options.table));
}

async function readVersion(connection: Queryable, table: string): Promise<number> {
  const result = await connection.query(
    `SELECT pg_catalog.obj_description(pg_class.oid, 'pg_class') AS version
       FROM pg_class
      WHERE pg_class.relname = $1 AND pg_catalog.pg_table_is_visible(pg_class.oid)`,
    [table],
  );
  const version = Number(result.rows[0]?.version);
  return Number.isInteger(version) ? version : 0;
}

// Processes that migrate at once, as several booting together do, take
// turns, and each reads the version the one before it left.
async function lockedVersion(connection: Queryable, table: string): Promise<number> {
  await connection.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`legion_migrate:${table}`]);
  return readVersion(connection, table);
}

/**
 * Creates or upgrades the table the store and the rate limiter share.
 * Versioned and safe to run on every boot, by any number of processes at
 * once: only versions that have not run are applied, and the version reached
 * is recorded in the table's comment. Other Legion implementations default to
 * the same table name with other columns, so pick another `table` when one
 * shares the database.
 */
export async function migrate(pool: PostgresPool, options: MigrationOptions = {}): Promise<void> {
  const table = checkedTable(options.table);
  const target = options.version ?? CURRENT_VERSION;
  if ((await readVersion(pool, table)) >= target) return;

  await inTransaction(pool, async (connection) => {
    const current = await lockedVersion(connection, table);
    if (current >= target) return;
    for (let version = current + 1; version <= target; version++) {
      for (const statement of UP[version]?.(table) ?? []) await connection.query(statement);
    }
    await connection.query(`COMMENT ON TABLE ${table} IS '${target}'`);
  });
}

/** Undoes migrations down to `version`, by default all of them, dropping the table. */
export async function rollback(pool: PostgresPool, options: MigrationOptions = {}): Promise<void> {
  const table = checkedTable(options.table);
  const target = options.version ?? 0;
  if ((await readVersion(pool, table)) <= target) return;

  await inTransaction(pool, async (connection) => {
    const current = await lockedVersion(connection, table);
    if (current <= target) return;
    for (let version = current; version > target; version--) {
      for (const statement of DOWN[version]?.(table) ?? []) await connection.query(statement);
    }
    if (target > 0) await connection.query(`COMMENT ON TABLE ${table} IS '${target}'`);
  });
}

const UP: Record<number, (table: string) => string[]> = {
  1: (table) => [
    `CREATE TABLE IF NOT EXISTS ${table} (
       agent_id text PRIMARY KEY,
       agent text,
       parent_agent_id text,
       status text NOT NULL DEFAULT 'idle',
       started_at timestamptz,
       conversation_state bytea,
       usage jsonb NOT NULL DEFAULT '[]',
       rate_limit_metadata jsonb,
       inserted_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS ${table}_rate_limit_metadata_gin_idx
       ON ${table} USING gin (rate_limit_metadata jsonb_path_ops)`,
    `CREATE OR REPLACE FUNCTION ${table}_notify() RETURNS trigger AS $$
     BEGIN
       PERFORM pg_notify('${table}', NEW.agent_id);
       RETURN NEW;
     END;
     $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS ${table}_notify ON ${table}`,
    `CREATE TRIGGER ${table}_notify AFTER INSERT OR UPDATE ON ${table}
       FOR EACH ROW EXECUTE FUNCTION ${table}_notify()`,
  ],
};

const DOWN: Record<number, (table: string) => string[]> = {
  1: (table) => [`DROP TABLE IF EXISTS ${table}`, `DROP FUNCTION IF EXISTS ${table}_notify()`],
};

async function inTransaction<Result>(
  pool: PostgresPool,
  work: (connection: Queryable) => Promise<Result>,
): Promise<Result> {
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    const result = await work(connection);
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export interface PostgresStoreOptions {
  pool: PostgresPool;
  /** Default `"legion_agents"`. */
  table?: string;
  /** `"step"` also saves after every evaluation result and recoverable error. Default `"turn"`. */
  persistenceFrequency?: PersistenceFrequency;
}

/**
 * A store backed by Postgres: one row per conversation, upserted on every
 * save. Create the table with `migrate` first.
 *
 * A conversation's state is saved as compressed JSON, its usage as `jsonb`.
 * The row's `status` is `'running'` while a turn runs. The migration installs
 * a trigger that `pg_notify`s the table's name with the `agent_id` on every
 * insert and update, so a consumer can follow changes without polling.
 *
 * Several processes may share the table, but serve each conversation from
 * one process at a time, as an agent lives in the memory of one. What the
 * store guards itself is the turn: every turn claims its `agent_id` for its
 * process while it runs (see `claim`), so a turn that would overlap one
 * another process runs fails with `ClaimedElsewhereError` instead of running
 * twice, and recovery skips every turn a live process is running. Claims are
 * session-level advisory locks, so the pool must hand out real server
 * sessions: pgbouncer in transaction mode does not. The pool must hold at
 * least two connections: one holds this process's claims, the others save.
 */
export class PostgresStore implements Store {
  readonly pool: PostgresPool;
  readonly table: string;
  readonly persistenceFrequency: PersistenceFrequency;

  readonly #claims = new Map<string, number>();
  #claimsConnection: PooledConnection | undefined;
  #onClaimsError: ((error: Error) => void) | undefined;
  #claimsQueue: Promise<unknown> = Promise.resolve();

  constructor(options: PostgresStoreOptions) {
    const max = options.pool.options?.max;
    if (typeof max === "number" && max < 2) {
      throw new RangeError(
        "a PostgresStore needs a pool of at least two connections: one holds the claims of " +
          `running turns, the others save; got max: ${max}`,
      );
    }
    this.pool = options.pool;
    this.table = checkedTable(options.table);
    this.persistenceFrequency = options.persistenceFrequency ?? "turn";
  }

  async get(agentId: string): Promise<StorePayload | undefined> {
    if (typeof agentId !== "string") return undefined;
    const result = await this.pool.query(`SELECT * FROM ${this.table} WHERE agent_id = $1`, [
      agentId,
    ]);
    return result.rows[0] && decodeRow(result.rows[0]);
  }

  async list(limit: number): Promise<StorePayload[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.table} ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return Promise.all(result.rows.map(decodeRow));
  }

  // A partial upsert: only the fields the payload carries are written, so a
  // state-only save keeps the identity and the running status.
  async save(payload: StorePayload): Promise<void> {
    if (typeof payload?.agentId !== "string" || !payload.agentId.isWellFormed()) {
      throw new TypeError("a payload must carry a string agentId");
    }
    const unknown = Object.keys(payload).filter((key) => !PAYLOAD_KEYS.has(key));
    if (unknown.length > 0) throw new TypeError(`unknown payload fields: ${unknown.join(", ")}`);

    const columns: Record<string, unknown> = { updated_at: new Date() };
    if (payload.agent !== undefined) columns.agent = payload.agent;
    if (payload.parentAgentId !== undefined) columns.parent_agent_id = payload.parentAgentId;
    if (payload.status !== undefined) columns.status = payload.status;
    if (payload.startedAt !== undefined) columns.started_at = payload.startedAt;
    if (payload.usage !== undefined) columns.usage = JSON.stringify(payload.usage);
    if (payload.rateLimitMetadata !== undefined) {
      columns.rate_limit_metadata = JSON.stringify(payload.rateLimitMetadata);
    }
    if (payload.conversationState !== undefined) {
      columns.conversation_state = await compress(JSON.stringify(payload.conversationState));
    }

    const names = Object.keys(columns);
    await this.pool.query(
      `INSERT INTO ${this.table} (agent_id, ${names.join(", ")})
       VALUES ($1, ${names.map((_name, index) => `$${index + 2}`).join(", ")})
       ON CONFLICT (agent_id) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`).join(", ")}`,
      [payload.agentId, ...Object.values(columns)],
    );
  }

  /**
   * Claims `agentId` for this process and resolves whether it got it:
   * `false` while another process holds it. `release` gives it up.
   *
   * A claim is a session-level advisory lock on the table and the id. All
   * of the store's claims share one connection of the pool, taken with the
   * first claim and given back with the last, and claims and releases run
   * one at a time on it, so claims hold one connection whatever the number
   * of turns under way. They end with the process that holds them. If that
   * connection breaks, the claims are lost: that is logged as a warning, and
   * the next claim takes a fresh connection.
   */
  claim(agentId: string): Promise<boolean> {
    return this.#oneAtATime(async () => {
      // No row can be saved under it, so there is nothing to claim.
      if (!isStorable(agentId)) return true;
      const held = this.#claims.get(agentId) ?? 0;
      if (held > 0) {
        this.#claims.set(agentId, held + 1);
        return true;
      }

      const connection = await this.#connectionForClaims();
      let claimed: boolean;
      try {
        const result = await connection.query(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS claimed",
          [this.#claimKey(agentId)],
        );
        claimed = result.rows[0]?.claimed === true;
      } catch (error) {
        this.#dropClaims(connection, error);
        throw error;
      }
      if (claimed) this.#claims.set(agentId, 1);
      else if (this.#claims.size === 0) this.#giveBackClaimsConnection();
      return claimed;
    });
  }

  /** Gives up one claim on `agentId` that `claim` took. */
  release(agentId: string): Promise<void> {
    return this.#oneAtATime(async () => {
      const held = this.#claims.get(agentId) ?? 0;
      if (held > 1) this.#claims.set(agentId, held - 1);
      if (held !== 1) return;

      this.#claims.delete(agentId);
      const connection = this.#claimsConnection as PooledConnection;
      try {
        await connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
          this.#claimKey(agentId),
        ]);
      } catch (error) {
        this.#dropClaims(connection, error);
        return;
      }
      if (this.#claims.size === 0) this.#giveBackClaimsConnection();
    });
  }

  #oneAtATime<Result>(work: () => Promise<Result>): Promise<Result> {
    const done = this.#claimsQueue.then(work);
    this.#claimsQueue = done.catch(() => {});
    return done;
  }

  #claimKey(agentId: string): string {
    return `${this.table}:${agentId}`;
  }

  async #connectionForClaims(): Promise<PooledConnection> {
    if (this.#claimsConnection) return this.#claimsConnection;
    const connection = await this.pool.connect();
    // Stays attached once the connection is dropped: a broken connection
    // may report more errors, and one nobody listens to ends the process.
    const onError = (error: Error) => this.#dropClaims(connection, error);
    connection.on?.("error", onError);
    this.#claimsConnection = connection;
    this.#onClaimsError = onError;
    return connection;
  }

  #giveBackClaimsConnection(): void {
    const connection = this.#claimsConnection;
    if (!connection) return;
    this.#claimsConnection = undefined;
    if (this.#onClaimsError) connection.off?.("error", this.#onClaimsError);
    connection.release();
  }

  #dropClaims(connection: PooledConnection, error: unknown): void {
    if (this.#claimsConnection !== connection) return;
    if (this.#claims.size > 0) {
      logger().warn(
        `This process lost its claims on ${this.#claims.size} agent ids in ${this.table}: the ` +
          `connection holding them broke (${String(error)}). Turns under way go on, but another ` +
          "process may now start them too",
      );
    }
    this.#claims.clear();
    this.#claimsConnection = undefined;
    connection.release(error instanceof Error ? error : true);
  }
}

function isStorable(agentId: unknown): agentId is string {
  return typeof agentId === "string" && agentId.isWellFormed() && !agentId.includes("\u0000");
}

const PAYLOAD_KEYS = new Set([
  "agentId",
  "agent",
  "parentAgentId",
  "status",
  "startedAt",
  "conversationState",
  "usage",
  "rateLimitMetadata",
]);

async function decodeRow(row: Record<string, unknown>): Promise<StorePayload> {
  const state = row.conversation_state as Buffer | null;
  return {
    agentId: row.agent_id as string,
    agent: (row.agent as string | null) ?? undefined,
    parentAgentId: (row.parent_agent_id as string | null) ?? undefined,
    status: row.status as AgentStatus,
    startedAt: (row.started_at as Date | null) ?? undefined,
    conversationState: state
      ? {
          messages: [],
          bindings: undefined,
          executorState: null,
          ...(JSON.parse((await decompress(state)).toString("utf8")) as Partial<ConversationState>),
        }
      : undefined,
    usage: row.usage as UsageEntry[],
    rateLimitMetadata: (row.rate_limit_metadata as Record<string, unknown> | null) ?? undefined,
  };
}

export interface PostgresRateLimiterOptions {
  pool: PostgresPool;
  /** The store's table. Default `"legion_agents"`. */
  table?: string;
  /**
   * Whether an agent whose row says `running` is still alive, for
   * `maxRunningAgents`: a turn interrupted by a crash never writes `idle`
   * back, and must not hold a slot. Default: whether this process runs it,
   * which is right for one process; an application on several supplies its
   * own answer.
   */
  isRunning?: (agentId: string) => boolean | Promise<boolean>;
}

/**
 * A rate limiter backed by Postgres, sharing the table of a `PostgresStore`
 * on the same pool: it keeps each agent's group membership there and counts
 * the usage the store records.
 *
 * All rules are evaluated in one transaction: the limiter locks every
 * distinct identity (in a global order, so agents naming the same identities
 * in different orders cannot deadlock), records the agent, then checks the
 * rules in the order given. The first violated rule rolls the whole call
 * back, leaving a record only for allowed calls.
 *
 * An agent's rule identities are merged into one JSON document and matched
 * by containment: a rule counts every agent whose document contains its
 * identity, so `{ ip }` also covers an agent recorded with `{ ip, tenant }`.
 *
 * `maxAgents` counts agents by their start time and includes the caller.
 * `maxRunningAgents` counts matching agents that are mid-turn, however long
 * ago the turn started; the caller is marked running in the same
 * transaction, so concurrent starts see each other. `maxTokens` and
 * `maxEvals` sum the `totalTokens` and `evals` of usage recorded inside the
 * window; once the total reaches the maximum, later calls are denied. Limits
 * are checked when a turn starts and never during one, so one turn can carry
 * the total past `maxTokens` before the next is denied.
 *
 * The last three read what the agent's store writes, so they need that
 * store to be a `PostgresStore` on this pool and table.
 */
export class PostgresRateLimiter implements RateLimiter {
  readonly #pool: PostgresPool;
  readonly #table: string;
  readonly #isRunning: (agentId: string) => boolean | Promise<boolean>;

  constructor(options: PostgresRateLimiterOptions) {
    this.#pool = options.pool;
    this.#table = checkedTable(options.table);
    this.#isRunning = options.isRunning ?? isRunning;
  }

  async enforce(agentId: string, rules: readonly CompleteRule[], spend: Spend = {}): Promise<void> {
    if (typeof agentId !== "string" || !Array.isArray(rules)) {
      throw new TypeError("enforce takes an agent id and a list of rules");
    }
    const table = this.#table;
    const metadata = JSON.stringify(Object.assign({}, ...rules.map((rule) => rule.identity)));
    const markRunning = rules.some((rule) => rule.policy.maxRunningAgents !== undefined);
    const identities = [...new Set(rules.map((rule) => canonicalJson(rule.identity)))].sort();

    await inTransaction(this.#pool, async (connection) => {
      // Serializes concurrent calls for one identity, so `maxAgents` counts
      // every transaction in flight and not only the committed ones.
      for (const identity of identities) {
        await connection.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identity]);
      }

      const now = new Date();
      await connection.query(
        markRunning
          ? `INSERT INTO ${table} (agent_id, rate_limit_metadata, started_at, status)
             VALUES ($1, $2::jsonb, $3, 'running')
             ON CONFLICT (agent_id) DO UPDATE
               SET rate_limit_metadata = EXCLUDED.rate_limit_metadata, status = 'running'`
          : `INSERT INTO ${table} (agent_id, rate_limit_metadata, started_at)
             VALUES ($1, $2::jsonb, $3)
             ON CONFLICT (agent_id) DO UPDATE
               SET rate_limit_metadata = EXCLUDED.rate_limit_metadata
             WHERE ${table}.rate_limit_metadata IS DISTINCT FROM EXCLUDED.rate_limit_metadata`,
        [agentId, metadata, now],
      );

      for (const rule of rules) {
        const usage = await this.#measure(connection, rule.identity, rule.policy, now);
        const violations = findViolations(usage, rule.policy);
        if (violations.length > 0) {
          throw new RateLimitExceededError(agentId, rule.identity, rule.policy, usage, violations);
        }
      }

      // Recorded under the same locks, so the next call for these identities
      // counts it. The agent's next save replaces it with its own entry.
      if (spend.evals && rules.some((rule) => rule.policy.maxEvals !== undefined)) {
        await connection.query(
          `UPDATE ${table} SET usage = usage || $2::jsonb, updated_at = now() WHERE agent_id = $1`,
          [agentId, JSON.stringify([spentEval(now.getTime())])],
        );
      }
    });
  }

  checkStore(store: Store | undefined, trackUsage: boolean, rules: readonly CompleteRule[]): void {
    const limits = storeBackedLimits(rules);
    if (limits.length === 0) return;
    if (
      !(store instanceof PostgresStore) ||
      store.pool !== this.#pool ||
      store.table !== this.#table
    ) {
      throw new TypeError(
        `rate-limit rules with ${limits.join(", ")} need a PostgresStore on the limiter's pool and table`,
      );
    }
    if (!trackUsage && limits.some((limit) => limit !== "maxRunningAgents")) {
      throw new TypeError(
        "rate-limit rules with maxTokens or maxEvals need usage tracking, which `trackUsage: false` turns off",
      );
    }
  }

  async #measure(
    connection: Queryable,
    identity: Readonly<Record<string, unknown>>,
    policy: Policy,
    now: Date,
  ): Promise<MeasuredUsage> {
    const table = this.#table;
    const encoded = JSON.stringify(identity);
    const cutoff = new Date(now.getTime() - policy.windowMs);
    const usage: MeasuredUsage = {};

    if (policy.maxAgents !== undefined) {
      const result = await connection.query(
        `SELECT count(*) AS total FROM ${table}
          WHERE rate_limit_metadata @> $1::jsonb AND started_at >= $2`,
        [encoded, cutoff],
      );
      usage.agents = Number(result.rows[0]?.total);
    }

    if (policy.maxRunningAgents !== undefined) {
      const result = await connection.query(
        `SELECT agent_id FROM ${table} WHERE rate_limit_metadata @> $1::jsonb AND status = 'running'`,
        [encoded],
      );
      const alive = await Promise.all(
        result.rows.map((row) => this.#isRunning(row.agent_id as string)),
      );
      usage.running = alive.filter(Boolean).length;
    }

    // Entries without the key add nothing.
    const sum = async (key: string) => {
      const result = await connection.query(
        `SELECT coalesce(sum((entry->>$2)::numeric), 0) AS total
           FROM ${table} CROSS JOIN LATERAL jsonb_array_elements(usage) AS entry
          WHERE rate_limit_metadata @> $1::jsonb
            AND updated_at >= $3
            AND (entry->>'at')::numeric >= $4`,
        [encoded, key, cutoff, cutoff.getTime()],
      );
      return Number(result.rows[0]?.total);
    };
    if (policy.maxTokens !== undefined) usage.tokens = await sum("totalTokens");
    if (policy.maxEvals !== undefined) usage.evals = await sum("evals");

    return usage;
  }
}

// One spelling per identity, whatever order its keys were written in.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([first], [second]) => (first < second ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
