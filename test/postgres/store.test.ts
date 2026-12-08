import type pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defineAgent, type StorePayload, start } from "../../src/index.js";
import { migrate, migratedVersion, PostgresStore, rollback } from "../../src/postgres/index.js";
import { evalAndContinue, returns, scriptedModel, withTokens } from "../support/scripted-model.js";
import { uniqueId } from "../support/stores.js";
import { MathTool } from "../support/tools.js";
import { listener, testPool, uniqueTable } from "./support.js";

const pool = await testPool();
const table = uniqueTable();

describe.skipIf(!pool)("PostgresStore", () => {
  const database = pool as pg.Pool;
  const store = new PostgresStore({ pool: database, table });

  beforeAll(() => migrate(database, { table }));
  afterAll(async () => {
    await rollback(database, { table });
    await database.end();
  });

  const full = (agentId: string): StorePayload => ({
    agentId,
    agent: "StoredAgent",
    parentAgentId: "parent-1",
    status: "running",
    startedAt: new Date("2026-11-09T10:00:00.123Z"),
    conversationState: {
      messages: [{ role: "user", type: "user", content: "héllo \u0000 🙂", at: 1 }],
      bindings: { x: 1, nested: { list: [1, "two", null] } },
      baseBindings: { x: 0 },
      executorState: { phase: "awaiting_llm", iteration: 2, retries: 1 },
    },
    usage: [
      {
        at: 1_789_654_321_000,
        messageIndex: 0,
        totalTokens: 17,
        inputTokenDetails: { noCacheTokens: 12 },
      },
    ],
    rateLimitMetadata: { ip: "203.0.113.42" },
  });

  test("save fully inserts every payload field and get reads it back", async () => {
    const agentId = uniqueId();
    await store.save(full(agentId));
    expect(await store.get(agentId)).toEqual(full(agentId));
  });

  test("get returns undefined for an id it does not hold, or that is not a string", async () => {
    expect(await store.get(uniqueId("missing"))).toBeUndefined();
    expect(await store.get(42 as never)).toBeUndefined();
  });

  test("save partially inserts only the supplied fields", async () => {
    const agentId = uniqueId();
    await store.save({ agentId });
    expect(await store.get(agentId)).toEqual({
      agentId,
      agent: undefined,
      parentAgentId: undefined,
      status: "idle",
      startedAt: undefined,
      conversationState: undefined,
      usage: [],
      rateLimitMetadata: undefined,
    });
  });

  test("a partial upsert preserves omitted fields and advances updated_at", async () => {
    const agentId = uniqueId();
    await store.save(full(agentId));
    const before = await database.query(
      `SELECT inserted_at, updated_at FROM ${table} WHERE agent_id = $1`,
      [agentId],
    );

    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({ agentId, status: "idle" });
    await store.save({
      agentId,
      conversationState: { messages: [], bindings: undefined, executorState: null },
    });

    const stored = await store.get(agentId);
    expect(stored).toMatchObject({
      agent: "StoredAgent",
      parentAgentId: "parent-1",
      status: "idle",
      rateLimitMetadata: { ip: "203.0.113.42" },
    });
    expect(stored?.usage).toEqual(full(agentId).usage);
    expect(stored?.conversationState).toEqual({ messages: [], executorState: null });

    const after = await database.query(
      `SELECT inserted_at, updated_at FROM ${table} WHERE agent_id = $1`,
      [agentId],
    );
    expect(after.rows[0].inserted_at).toEqual(before.rows[0].inserted_at);
    expect(after.rows[0].updated_at.getTime()).toBeGreaterThan(before.rows[0].updated_at.getTime());
  });

  test("stores usage as queryable jsonb and the conversation compressed", async () => {
    const agentId = uniqueId();
    await store.save(full(agentId));
    const row = await database.query(
      `SELECT jsonb_typeof(usage) AS kind, usage->0->>'totalTokens' AS tokens, conversation_state FROM ${table} WHERE agent_id = $1`,
      [agentId],
    );
    expect(row.rows[0]).toMatchObject({ kind: "array", tokens: "17" });
    expect((row.rows[0].conversation_state as Buffer).subarray(0, 2)).toEqual(
      Buffer.from([0x1f, 0x8b]),
    );
  });

  test("save rejects unknown payload fields and a non-string id without inserting a row", async () => {
    const agentId = uniqueId();
    await expect(store.save({ agentId, colour: "blue" } as never)).rejects.toThrow(
      "unknown payload fields: colour",
    );
    await expect(store.save({ agentId: 7 } as never)).rejects.toThrow("string agentId");
    await expect(store.save({} as never)).rejects.toThrow("string agentId");
    expect(await store.get(agentId)).toBeUndefined();
  });

  test("claims an interrupted run for one recovery, however many ask at once", async () => {
    const agentId = uniqueId();
    await store.save({ agentId, status: "running" });
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimRecovery(agentId)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await store.get(agentId))?.status).toBe("idle");
    expect(await store.claimRecovery(uniqueId("missing"))).toBe(false);
  });

  test("list returns the newest conversations first, up to the limit", async () => {
    const ids = [uniqueId("list"), uniqueId("list"), uniqueId("list")];
    for (const agentId of ids) {
      await store.save({ agentId, agent: "ListedAgent" });
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    await store.save({ agentId: ids[0] as string, status: "idle" });

    const listed = (await store.list(1000))
      .filter((row) => row.agent === "ListedAgent")
      .map((row) => row.agentId);
    expect(listed).toEqual([ids[0], ids[2], ids[1]]);
    expect(await store.list(2)).toHaveLength(2);
  });

  test("notifies the table's channel with the agent id on every save", async () => {
    const client = listener();
    await client.connect();
    const heard: string[] = [];
    client.on("notification", (notification) => heard.push(notification.payload ?? ""));
    await client.query(`LISTEN ${table}`);

    const agentId = uniqueId("notified");
    await store.save({ agentId });
    await store.save({ agentId, status: "running" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await client.end();

    expect(heard.filter((payload) => payload === agentId)).toHaveLength(2);
  });

  test("a table name is checked before it reaches SQL", () => {
    for (const name of ["agents; DROP TABLE users", "Agents", "my-table", ""]) {
      expect(() => new PostgresStore({ pool: database, table: name })).toThrow(
        "a table name must be",
      );
    }
    expect(new PostgresStore({ pool: database }).table).toBe("evoca_agents");
    expect(
      new PostgresStore({ pool: database, persistenceFrequency: "step" }).persistenceFrequency,
    ).toBe("step");
    expect(store.persistenceFrequency).toBe("turn");
  });

  test("an agent's conversation, variables and usage survive a restart", async () => {
    const stepStore = new PostgresStore({ pool: database, table, persistenceFrequency: "step" });
    const Persisted = defineAgent({
      name: "PersistedAgent",
      description: "Persists.",
      tools: [MathTool],
      bindingScope: "conversation",
    });
    const agentId = uniqueId("persisted");

    const first = await start(Persisted, {
      store: stepStore,
      agentId,
      model: scriptedModel([
        withTokens(evalAndContinue("total = await MathTool.add(40, 2)"), 9),
        withTokens(returns("stored"), 4),
      ]),
    });
    expect(await first.call("remember 42")).toEqual({ status: "ok", result: "stored" });
    await first.stop();

    const stored = await stepStore.get(agentId);
    expect(stored).toMatchObject({ agent: "PersistedAgent", status: "idle" });
    expect(
      stored?.usage?.map((entry) => [entry.totalTokens, entry.evals, entry.messageIndex]),
    ).toEqual([
      [9, 1, 1],
      [4, undefined, 3],
    ]);
    expect(stored?.conversationState).toMatchObject({
      bindings: { total: 42 },
      executorState: null,
    });

    const second = await start(Persisted, { store: stepStore, agentId });
    expect(second.messages.map((entry) => entry.type)).toEqual([
      "system",
      "user",
      "assistant",
      "eval_result",
      "assistant",
    ]);
    expect(await second.eval("return total + 1")).toMatchObject({
      status: "ok",
      text: expect.stringContaining("43"),
    });
    await second.stop();
  });

  test("processes that migrate at once, as several booting together do, all succeed", async () => {
    for (let round = 0; round < 3; round++) {
      const scratch = uniqueTable();
      const results = await Promise.allSettled(
        Array.from({ length: 3 }, () => migrate(database, { table: scratch })),
      );
      expect(results.filter((result) => result.status === "rejected")).toEqual([]);
      expect(await migratedVersion(database, { table: scratch })).toBe(1);
      const rollbacks = await Promise.allSettled(
        Array.from({ length: 3 }, () => rollback(database, { table: scratch })),
      );
      expect(rollbacks.filter((result) => result.status === "rejected")).toEqual([]);
      expect(await migratedVersion(database, { table: scratch })).toBe(0);
    }
  });

  test("the migration can be rolled back, reapplied, and rerun safely", async () => {
    const scratch = uniqueTable();
    expect(await migratedVersion(database, { table: scratch })).toBe(0);

    await migrate(database, { table: scratch });
    await migrate(database, { table: scratch });
    expect(await migratedVersion(database, { table: scratch })).toBe(1);
    const scratchStore = new PostgresStore({ pool: database, table: scratch });
    await scratchStore.save({ agentId: "kept" });

    await rollback(database, { table: scratch });
    await rollback(database, { table: scratch });
    expect(await migratedVersion(database, { table: scratch })).toBe(0);
    await expect(scratchStore.get("kept")).rejects.toThrow(/does not exist/);

    await migrate(database, { table: scratch });
    expect(await scratchStore.get("kept")).toBeUndefined();
    const index = await database.query(
      "SELECT indexdef FROM pg_indexes WHERE tablename = $1 AND indexname = $2",
      [scratch, `${scratch}_rate_limit_metadata_gin_idx`],
    );
    expect(index.rows[0].indexdef).toContain("jsonb_path_ops");
    await rollback(database, { table: scratch });
  });
});
