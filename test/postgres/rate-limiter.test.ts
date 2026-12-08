import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  configure,
  defineAgent,
  MemoryStore,
  type Policy,
  RateLimitExceededError,
  type RunningAgent,
  start,
} from "../../src/index.js";
import { migrate, PostgresRateLimiter, PostgresStore, rollback } from "../../src/postgres/index.js";
import { evalAndContinue, returns, scriptedModel, withTokens } from "../support/scripted-model.js";
import { sleep, uniqueId } from "../support/stores.js";
import { NoToolAgent, SlowTool } from "../support/tools.js";
import { listener, testPool, uniqueTable } from "./support.js";

const pool = await testPool();
const table = uniqueTable();
const OUTSIDE_WINDOW = 120_000;

describe.skipIf(!pool)("PostgresRateLimiter", () => {
  const database = pool as pg.Pool;
  const store = new PostgresStore({ pool: database, table });
  const live = new Set<string>();
  const limiter = new PostgresRateLimiter({
    pool: database,
    table,
    isRunning: (agentId) => live.has(agentId),
  });
  const running: RunningAgent[] = [];

  beforeAll(() => migrate(database, { table }));
  afterEach(() => {
    for (const agent of running.splice(0)) agent.kill();
    configure({});
  });
  afterAll(async () => {
    await rollback(database, { table });
    await database.end();
  });

  const identity = (key = "ip") => ({ [key]: uniqueId(key) });
  const policy = (limits: Partial<Policy> = {}): Policy => ({ windowMs: 60_000, ...limits });
  const rule = (group: Record<string, unknown>, limits: Partial<Policy> = {}) => ({
    identity: group,
    policy: policy(limits),
  });
  const agentId = () => uniqueId("agent");

  async function insertAgent(
    group: Record<string, unknown>,
    options: {
      startedAt?: Date;
      usage?: unknown[];
      updatedAt?: Date;
      status?: string;
      agentId?: string;
    } = {},
  ): Promise<string> {
    const id = options.agentId ?? agentId();
    await database.query(
      `INSERT INTO ${table} (agent_id, rate_limit_metadata, started_at, usage, updated_at, status)
       VALUES ($1, $2::jsonb, $3, $4::jsonb, $5, $6)`,
      [
        id,
        JSON.stringify(group),
        options.startedAt ?? new Date(),
        JSON.stringify(options.usage ?? []),
        options.updatedAt ?? new Date(),
        options.status ?? "idle",
      ],
    );
    return id;
  }

  const tokens = (totalTokens: number, at = Date.now()) => ({ totalTokens, at });
  const evals = (count: number, at = Date.now()) =>
    Array.from({ length: count }, () => ({ evals: 1, at }));
  const outsideWindow = () => new Date(Date.now() - OUTSIDE_WINDOW);
  const countRows = async (group: Record<string, unknown>) =>
    Number(
      (
        await database.query(
          `SELECT count(*) AS total FROM ${table} WHERE rate_limit_metadata @> $1::jsonb`,
          [JSON.stringify(group)],
        )
      ).rows[0].total,
    );

  test("allows exactly maxAgents matching agents and rejects the next", async () => {
    const ip = identity();
    await limiter.enforce(agentId(), [rule(ip, { maxAgents: 2 })]);
    await limiter.enforce(agentId(), [rule(ip, { maxAgents: 2 })]);

    const attempt = limiter.enforce("denied-agent", [rule(ip, { maxAgents: 2 })]);
    await expect(attempt).rejects.toThrow(RateLimitExceededError);
    await expect(attempt).rejects.toMatchObject({
      agentId: "denied-agent",
      identity: ip,
      violations: ["maxAgents"],
      usage: { agents: 3 },
    });
    expect(await countRows(ip)).toBe(2);
  });

  test("counts a broader identity's agents with more specific metadata", async () => {
    const ip = identity();
    await limiter.enforce(agentId(), [rule({ ...ip, tenant: "acme" })]);
    await expect(limiter.enforce(agentId(), [rule(ip, { maxAgents: 1 })])).rejects.toThrow(
      RateLimitExceededError,
    );
  });

  test("does not count agents whose starts predate the window", async () => {
    const ip = identity();
    await insertAgent(ip, { startedAt: outsideWindow() });
    await limiter.enforce(agentId(), [rule(ip, { maxAgents: 1 })]);
  });

  test("counts timestamped token usage from agents started before the window", async () => {
    const ip = identity();
    await insertAgent(ip, { startedAt: outsideWindow(), usage: [tokens(10)] });
    await expect(limiter.enforce(agentId(), [rule(ip, { maxTokens: 10 })])).rejects.toMatchObject({
      violations: ["maxTokens"],
      usage: { tokens: 10 },
    });
  });

  test("does not count token usage outside the window, or rows untouched since before it", async () => {
    const stale = identity();
    await insertAgent(stale, { usage: [tokens(10, Date.now() - OUTSIDE_WINDOW)] });
    await limiter.enforce(agentId(), [rule(stale, { maxTokens: 10 })]);

    // Usage is only ever appended by a save, and every save bumps updated_at.
    const untouched = identity();
    await insertAgent(untouched, { usage: [tokens(10)], updatedAt: outsideWindow() });
    await limiter.enforce(agentId(), [rule(untouched, { maxTokens: 10 })]);
  });

  test("allows calls while recorded evals stay below maxEvals and rejects when they reach it, reporting the count", async () => {
    const ip = identity();
    await insertAgent(ip, { usage: evals(2) });
    await limiter.enforce(agentId(), [rule(ip, { maxEvals: 3 })]);

    await insertAgent(ip, { usage: evals(1) });
    await expect(limiter.enforce(agentId(), [rule(ip, { maxEvals: 3 })])).rejects.toMatchObject({
      violations: ["maxEvals"],
      usage: { evals: 3 },
    });
  });

  test("records the evaluations it allows with the check, so concurrent calls cannot spend past maxEvals", async () => {
    const ip = identity();
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () =>
        limiter.enforce(agentId(), [rule(ip, { maxEvals: 3 })], { evals: 1 }).then(
          () => "ok",
          (error) => (error instanceof RateLimitExceededError ? "exceeded" : String(error)),
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(3);
    expect(outcomes.filter((outcome) => outcome === "exceeded")).toHaveLength(7);

    const unlimited = identity();
    const id = agentId();
    await limiter.enforce(id, [rule(unlimited, { maxTokens: 10 })], { evals: 1 });
    expect((await store.get(id))?.usage).toEqual([]);
  });

  test("does not count evals outside the window or another identity's evals", async () => {
    const ip = identity();
    await insertAgent(ip, { usage: evals(5, Date.now() - OUTSIDE_WINDOW) });
    await insertAgent(identity(), { usage: evals(5) });
    await limiter.enforce(agentId(), [rule(ip, { maxEvals: 1 })]);
  });

  test("evals are not tokens and tokens are not evals", async () => {
    const ip = identity();
    await insertAgent(ip, { usage: [tokens(100), ...evals(1)] });
    await limiter.enforce(agentId(), [rule(ip, { maxEvals: 2, maxTokens: 101 })]);
    await expect(limiter.enforce(agentId(), [rule(ip, { maxEvals: 1 })])).rejects.toMatchObject({
      violations: ["maxEvals"],
    });
  });

  test("reports every active violation of a rule", async () => {
    const ip = identity();
    await insertAgent(ip, { usage: [tokens(10), ...evals(2)] });
    const attempt = limiter.enforce(agentId(), [
      rule(ip, { maxAgents: 1, maxTokens: 10, maxEvals: 2 }),
    ]);
    await expect(attempt).rejects.toMatchObject({
      violations: ["maxAgents", "maxTokens", "maxEvals"],
      usage: { agents: 2, tokens: 10, evals: 2 },
    });
  });

  test("zero limits allow none, and an unrestricted policy allows all", async () => {
    for (const limit of ["maxAgents", "maxRunningAgents", "maxTokens", "maxEvals"] as const) {
      const id = agentId();
      live.add(id);
      await expect(
        limiter.enforce(id, [rule(identity(), { [limit]: 0 })]),
        limit,
      ).rejects.toMatchObject({ violations: [limit] });
    }
    await limiter.enforce(agentId(), [rule(identity())]);
    await limiter.enforce(agentId(), []);
  });

  test("rejects arguments that are not an agent id and a list of rules", async () => {
    await expect(limiter.enforce(7 as never, [])).rejects.toThrow(
      "enforce takes an agent id and a list of rules",
    );
    await expect(limiter.enforce("agent", rule(identity()) as never)).rejects.toThrow(
      "enforce takes an agent id",
    );
  });

  describe("several rules", () => {
    test("records the merged identities of every rule, and counts the agent under each group", async () => {
      const ip = identity();
      const email = identity("email");
      const id = agentId();
      await limiter.enforce(id, [rule(ip), rule(email)]);

      expect((await store.get(id))?.rateLimitMetadata).toEqual({ ...ip, ...email });
      await expect(limiter.enforce(agentId(), [rule(ip, { maxAgents: 1 })])).rejects.toThrow(
        RateLimitExceededError,
      );
      await expect(limiter.enforce(agentId(), [rule(email, { maxAgents: 1 })])).rejects.toThrow(
        RateLimitExceededError,
      );
    });

    test("rejects the agent when any rule is violated and records nothing", async () => {
      const ip = identity();
      const email = identity("email");
      await insertAgent(email);
      const id = agentId();

      await expect(
        limiter.enforce(id, [rule(ip, { maxAgents: 5 }), rule(email, { maxAgents: 1 })]),
      ).rejects.toMatchObject({ identity: email });
      expect(await store.get(id)).toBeUndefined();
      expect(await countRows(ip)).toBe(0);
    });

    test("reports the first violated rule in list order", async () => {
      const ip = identity();
      const email = identity("email");
      await insertAgent({ ...ip, ...email });

      await expect(
        limiter.enforce(agentId(), [rule(email, { maxAgents: 1 }), rule(ip, { maxAgents: 1 })]),
      ).rejects.toMatchObject({ identity: email });
      await expect(
        limiter.enforce(agentId(), [rule(ip, { maxAgents: 1 }), rule(email, { maxAgents: 1 })]),
      ).rejects.toMatchObject({ identity: ip });
    });

    test("evaluates one identity under several windows", async () => {
      const ip = identity();
      await insertAgent(ip, { startedAt: new Date(Date.now() - 5_000) });

      await limiter.enforce(agentId(), [
        { identity: ip, policy: { windowMs: 1_000, maxAgents: 1 } },
      ]);
      const attempt = limiter.enforce(agentId(), [
        { identity: ip, policy: { windowMs: 1_000, maxAgents: 5 } },
        { identity: ip, policy: { windowMs: 60_000, maxAgents: 2 } },
      ]);
      await expect(attempt).rejects.toMatchObject({ policy: { windowMs: 60_000, maxAgents: 2 } });
    });

    // Rules lock their identities in a global order, so two agents naming the
    // same identities in different orders never deadlock; one of them wins
    // every shared group and the rest are denied, and only it leaves a row.
    test("allows exactly one agent under concurrent calls with overlapping rules in mixed order", async () => {
      const ipRule = rule(identity(), { maxAgents: 1 });
      const emailRule = rule(identity("email"), { maxAgents: 1 });

      const outcomes = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          limiter
            .enforce(agentId(), index % 2 === 0 ? [ipRule, emailRule] : [emailRule, ipRule])
            .then(
              () => "ok",
              (error: unknown) =>
                error instanceof RateLimitExceededError ? "exceeded" : `failed: ${String(error)}`,
            ),
        ),
      );

      expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "exceeded")).toHaveLength(19);
      expect(await countRows(ipRule.identity)).toBe(1);
    });
  });

  test("does not notify for a metadata upsert with an unchanged identity", async () => {
    const client = listener();
    await client.connect();
    const heard: string[] = [];
    client.on("notification", (notification) => heard.push(notification.payload ?? ""));
    await client.query(`LISTEN ${table}`);

    const id = agentId();
    const rules = [rule(identity())];
    await limiter.enforce(id, rules);
    await sleep(100);
    expect(heard.filter((payload) => payload === id)).toHaveLength(1);

    await limiter.enforce(id, rules);
    await sleep(100);
    await client.end();
    expect(heard.filter((payload) => payload === id)).toHaveLength(1);
  });

  test("moves an agent to its new identity without resetting its start time", async () => {
    const ip = identity();
    const otherIp = identity();
    const id = agentId();
    const startedAt = async () => (await store.get(id))?.startedAt?.getTime();

    await limiter.enforce(id, [rule(ip)]);
    const original = await startedAt();
    await sleep(5);
    await limiter.enforce(id, [rule(otherIp)]);
    expect(await startedAt()).toBe(original);

    await limiter.enforce(agentId(), [rule(ip, { maxAgents: 1 })]);
    await expect(limiter.enforce(agentId(), [rule(otherIp, { maxAgents: 1 })])).rejects.toThrow(
      RateLimitExceededError,
    );
  });

  describe("maxRunningAgents", () => {
    const liveAgent = () => {
      const id = agentId();
      live.add(id);
      return id;
    };

    test("allows exactly maxRunningAgents live agents mid-turn", async () => {
      const ip = identity();
      const rules = [rule(ip, { maxRunningAgents: 2 })];
      await limiter.enforce(liveAgent(), rules);
      await limiter.enforce(liveAgent(), rules);
      await expect(limiter.enforce(liveAgent(), rules)).rejects.toMatchObject({
        violations: ["maxRunningAgents"],
        usage: { running: 3 },
      });
    });

    test("frees the slot once the agent's turn ends", async () => {
      const ip = identity();
      const rules = [rule(ip, { maxRunningAgents: 1 })];
      const first = liveAgent();
      await limiter.enforce(first, rules);
      expect((await store.get(first))?.status).toBe("running");

      await store.save({ agentId: first, status: "idle" });
      await limiter.enforce(liveAgent(), rules);
    });

    test("does not count a running row whose agent is gone", async () => {
      const ip = identity();
      await insertAgent(ip, { status: "running" });
      await limiter.enforce(liveAgent(), [rule(ip, { maxRunningAgents: 1 })]);
    });

    test("keeps counting a turn that outlasts the window", async () => {
      const ip = identity();
      const old = liveAgent();
      await insertAgent(ip, {
        agentId: old,
        status: "running",
        startedAt: outsideWindow(),
        updatedAt: outsideWindow(),
      });
      await expect(
        limiter.enforce(liveAgent(), [rule(ip, { maxRunningAgents: 1 })]),
      ).rejects.toThrow(RateLimitExceededError);
    });

    test("leaves the status alone when no rule limits running agents", async () => {
      const id = liveAgent();
      await limiter.enforce(id, [rule(identity(), { maxAgents: 5 })]);
      expect((await store.get(id))?.status).toBe("idle");
    });

    test("allows exactly maxRunningAgents under concurrent calls", async () => {
      const rules = [rule(identity(), { maxRunningAgents: 3 })];
      const outcomes = await Promise.all(
        Array.from({ length: 12 }, () =>
          limiter.enforce(liveAgent(), rules).then(
            () => "ok",
            (error: unknown) =>
              error instanceof RateLimitExceededError ? "exceeded" : `failed: ${String(error)}`,
          ),
        ),
      );
      expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(3);
      expect(outcomes.filter((outcome) => outcome === "exceeded")).toHaveLength(9);
    });
  });

  describe("with agents", () => {
    const processLimiter = new PostgresRateLimiter({ pool: database, table });

    test("usage limits need a PostgresStore on the limiter's pool and table, and usage tracking", async () => {
      const rules = [rule(identity(), { maxTokens: 10 })];
      const message = "need a PostgresStore on the limiter's pool and table";

      await expect(
        start(NoToolAgent, { rateLimit: { limiter: processLimiter, rules } }),
      ).rejects.toThrow(message);
      await expect(
        start(NoToolAgent, {
          store: new MemoryStore(),
          agentId: agentId(),
          rateLimit: { limiter: processLimiter, rules },
        }),
      ).rejects.toThrow(message);
      const otherTable = new PostgresStore({ pool: database, table: "some_other_table" });
      await expect(
        start(NoToolAgent, {
          store: otherTable,
          agentId: agentId(),
          rateLimit: { limiter: processLimiter, rules },
        }),
      ).rejects.toThrow(message);

      configure({ trackUsage: false });
      await expect(
        start(NoToolAgent, {
          store,
          agentId: agentId(),
          rateLimit: { limiter: processLimiter, rules },
        }),
      ).rejects.toThrow("need usage tracking");
    });

    test("maxAgents needs no store, counts each agent from its start, and a denied start leaves no row", async () => {
      const ip = identity();
      const rules = [rule(ip, { maxAgents: 1 })];
      running.push(
        (await start(NoToolAgent, {
          rateLimit: { limiter: processLimiter, rules },
        })) as RunningAgent,
      );

      await expect(
        start(NoToolAgent, { rateLimit: { limiter: processLimiter, rules } }),
      ).rejects.toMatchObject({ violations: ["maxAgents"] });
      expect(await countRows(ip)).toBe(1);
    });

    test("a turn's recorded tokens and evals deny the next turn, before the model is asked", async () => {
      const ip = identity();
      const rules = [rule(ip, { maxTokens: 20, maxEvals: 5 })];
      const model = scriptedModel([
        withTokens(evalAndContinue("return 1"), 12),
        withTokens(returns("one"), 12),
        returns("never"),
      ]);
      const Spender = defineAgent({ name: "SpenderAgent", description: "Spends tokens." });
      const agent = await start(Spender, {
        model,
        store,
        agentId: agentId(),
        rateLimit: { limiter: processLimiter, rules },
      });
      running.push(agent as RunningAgent);

      expect(await agent.call("first")).toEqual({ status: "ok", result: "one" });
      expect(await agent.call("second")).toEqual({
        status: "cancel",
        reason: "rate_limited",
        violations: ["maxTokens"],
      });
      expect(model.requests).toHaveLength(2);
      expect((await store.get(agent.id))?.conversationState?.messages).toHaveLength(4);
    });

    test("evaluations racing across agents run no more than maxEvals, each counted once", async () => {
      const ip = identity();
      const rules = [rule(ip, { maxEvals: 3 })];
      const agents = await Promise.all(
        Array.from({ length: 6 }, () =>
          start(NoToolAgent, {
            store,
            agentId: agentId(),
            rateLimit: { limiter: processLimiter, rules },
          }),
        ),
      );
      running.push(...(agents as RunningAgent[]));

      const results = await Promise.all(agents.map((agent) => agent.eval("return 1")));
      expect(results.filter((result) => result.status === "ok")).toHaveLength(3);
      const counted = await database.query(
        `SELECT count(*) AS total FROM ${table} CROSS JOIN LATERAL jsonb_array_elements(usage) AS entry
         WHERE rate_limit_metadata @> $1::jsonb AND entry ? 'evals'`,
        [JSON.stringify(ip)],
      );
      expect(Number(counted.rows[0]?.total)).toBe(3);
    });

    test("a running turn holds a maxRunningAgents slot until it ends", async () => {
      const rules = [rule(identity(), { maxRunningAgents: 1 })];
      const Waiting = defineAgent({
        name: "PostgresWaitingAgent",
        description: "Waits.",
        tools: [SlowTool],
      });
      const first = await start(Waiting, {
        store,
        agentId: agentId(),
        rateLimit: { limiter: processLimiter, rules },
      });
      const second = await start(Waiting, {
        store,
        agentId: agentId(),
        rateLimit: { limiter: processLimiter, rules },
      });
      running.push(first as RunningAgent, second as RunningAgent);

      const busy = first.eval("return SlowTool.wait(300)");
      await sleep(100);
      expect(await second.eval("return 1")).toEqual({
        status: "cancel",
        reason: "rate_limited",
        violations: ["maxRunningAgents"],
      });
      await busy;
      expect(await second.eval("return 1")).toMatchObject({ status: "ok" });
    });
  });
});
