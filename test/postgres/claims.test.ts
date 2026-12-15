import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  ClaimedElsewhereError,
  configure,
  defineAgent,
  type Message,
  type RunningAgent,
  recover,
  recoverInterrupted,
  resume,
  type StorePayload,
  start,
} from "../../src/index.js";
import { migrate, PostgresStore, rollback } from "../../src/postgres/index.js";
import { returns, type ScriptedModel, scriptedModel } from "../support/scripted-model.js";
import { eventually, sleep, uniqueId } from "../support/stores.js";
import { otherPool, testPool, uniqueTable } from "./support.js";

const pool = await testPool();

// A resumed conversation finds its agent by name, so tests swap the script.
let script: ScriptedModel = scriptedModel([]);
const ClaimedAgent = defineAgent({
  name: "ClaimedAgent",
  description: "Runs turns.",
  model: (request) => script(request),
});

const at = 1_700_000_000_000;
const user = (content: string): Message => ({ role: "user", type: "user", content, at });

describe.skipIf(!pool)("turn claims on Postgres", () => {
  const database = pool as pg.Pool;
  // Two stores on two pools stand in for two processes.
  const elsewhere = otherPool(4);
  const table = uniqueTable();
  const here = new PostgresStore({ pool: database, table, persistenceFrequency: "step" });
  const there = new PostgresStore({ pool: elsewhere, table, persistenceFrequency: "step" });
  const tables = [table];
  const infos: string[] = [];
  const warnings: string[] = [];
  const running: RunningAgent[] = [];

  beforeAll(() => migrate(database, { table }));
  beforeEach(() => {
    infos.length = 0;
    warnings.length = 0;
    configure({
      logger: {
        info: (text) => void infos.push(text),
        warn: (text) => void warnings.push(text),
        error: (text) => void warnings.push(text),
      },
    });
  });
  afterEach(() => {
    for (const agent of running.splice(0)) agent.kill();
    configure({});
  });
  afterAll(async () => {
    for (const name of tables) await rollback(database, { table: name });
    await elsewhere.end();
    await database.end();
  });

  async function freshTable(): Promise<string> {
    const name = uniqueTable();
    await migrate(database, { table: name });
    tables.push(name);
    return name;
  }

  async function interrupted(store: PostgresStore, content = "compute"): Promise<string> {
    const agentId = uniqueId("claimed");
    await store.save({
      agentId,
      agent: "ClaimedAgent",
      status: "running",
      startedAt: new Date(),
      usage: [],
      conversationState: { messages: [user(content)], bindings: undefined, executorState: null },
    });
    return agentId;
  }

  test("a claim is held by one process at a time, and twice in one until its second release", async () => {
    const agentId = uniqueId();
    expect(await here.claim(agentId)).toBe(true);
    expect(await here.claim(agentId)).toBe(true);
    expect(await there.claim(agentId)).toBe(false);
    await here.release(agentId);
    expect(await there.claim(agentId)).toBe(false);
    await here.release(agentId);
    expect(await there.claim(agentId)).toBe(true);
    await there.release(agentId);
    await there.release(agentId);
    expect(await here.claim(agentId)).toBe(true);
    await here.release(agentId);
  });

  test("claims share one connection of the pool, given back with the last", async () => {
    const small = otherPool(2);
    const store = new PostgresStore({ pool: small, table });
    const ids = Array.from({ length: 5 }, () => uniqueId());
    try {
      expect(await Promise.all(ids.map((agentId) => store.claim(agentId)))).toEqual(
        ids.map(() => true),
      );
      expect(small.totalCount - small.idleCount).toBe(1);
      await Promise.all(ids.map((agentId) => store.release(agentId)));
      expect(small.totalCount - small.idleCount).toBe(0);
    } finally {
      await small.end();
    }
  });

  test("a store refuses a pool that cannot hold its claims and a save at once", async () => {
    const tiny = otherPool(1);
    try {
      expect(() => new PostgresStore({ pool: tiny, table })).toThrow(
        "a PostgresStore needs a pool of at least two connections",
      );
    } finally {
      await tiny.end();
    }
  });

  test("a turn holds the claim from before its message is saved to after its last save", async () => {
    let answer = () => {};
    script = scriptedModel([
      () => new Promise((resolve) => (answer = () => resolve(returns("done")))),
    ]);
    const agent = await start(ClaimedAgent, { store: here, agentId: uniqueId() });
    running.push(agent as RunningAgent);
    expect(await there.claim(agent.id)).toBe(true);
    await there.release(agent.id);

    const turn = agent.call("work");
    await eventually(() => script.requests.length === 1);
    expect(await there.claim(agent.id)).toBe(false);
    answer();
    expect(await turn).toEqual({ status: "ok", result: "done" });
    expect(await there.claim(agent.id)).toBe(true);
    await there.release(agent.id);
  });

  test("recovery skips a turn another process holds, and a resume fails while it does", async () => {
    const agentId = await interrupted(here);
    expect(await there.claim(agentId)).toBe(true);
    script = scriptedModel([]);

    expect(await recover(agentId, { store: here })).toBe("already_running");
    expect(infos).toEqual([
      `Recovery skips the agent ${agentId}: another process is running its turn`,
    ]);
    await expect(resume(agentId, { store: here })).rejects.toBeInstanceOf(ClaimedElsewhereError);
    expect((await here.get(agentId))?.status).toBe("running");
    expect(script.requests).toHaveLength(0);

    await there.release(agentId);
    script = scriptedModel([returns("finished")]);
    expect(await recover(agentId, { store: here })).toBe("recovered");
    expect((await here.get(agentId))?.status).toBe("idle");
  });

  test("a recovery holds the claim while it runs", async () => {
    const agentId = await interrupted(here);
    let answer = () => {};
    script = scriptedModel([
      () => new Promise((resolve) => (answer = () => resolve(returns("finished")))),
    ]);

    const recovering = recover(agentId, { store: here });
    await eventually(() => script.requests.length === 1);
    expect(await there.claim(agentId)).toBe(false);
    answer();
    expect(await recovering).toBe("recovered");
    expect(await there.claim(agentId)).toBe(true);
    await there.release(agentId);
  });

  test("cancelling a recovery keeps its claim until the turn ends, and leaves the turn running", async () => {
    class SlowSaves extends PostgresStore {
      gate: Promise<void> | undefined;
      override async save(payload: StorePayload): Promise<void> {
        if (payload.conversationState === undefined && payload.agent === undefined) await this.gate;
        await super.save(payload);
      }
    }
    const store = new SlowSaves({ pool: database, table, persistenceFrequency: "step" });
    const agentId = await interrupted(store);
    let letSave = () => {};
    store.gate = new Promise((resolve) => (letSave = resolve));
    script = scriptedModel([() => new Promise(() => {})]);

    const controller = new AbortController();
    const recovering = recover(agentId, { store, signal: controller.signal });
    await eventually(() => script.requests.length === 1);
    controller.abort(new Error("shutting down"));
    await sleep(50);
    expect(await there.claim(agentId)).toBe(false);

    letSave();
    await expect(recovering).rejects.toThrow("shutting down");
    expect(await there.claim(agentId)).toBe(true);
    await there.release(agentId);
    expect((await here.get(agentId))?.status).toBe("running");

    script = scriptedModel([returns("finished")]);
    expect(await recover(agentId, { store: here })).toBe("recovered");
  });

  test("a pool of two recovers three interrupted turns three at a time", async () => {
    const two = otherPool(2);
    const store = new PostgresStore({
      pool: two,
      table: await freshTable(),
      persistenceFrequency: "step",
    });
    try {
      const ids = [await interrupted(store), await interrupted(store), await interrupted(store)];
      let inFlight = 0;
      let peak = 0;
      script = scriptedModel(
        ids.map(() => async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await sleep(50);
          inFlight--;
          return returns("finished");
        }),
      );
      const recovered = await recoverInterrupted({
        stores: [store],
        scanLimit: 10,
        concurrency: 3,
      });
      expect(recovered.sort()).toEqual(ids.sort());
      expect(peak).toBe(3);
      expect(warnings).toEqual([]);
    } finally {
      await two.end();
    }
  });

  test("a handler holding a connection while it opens a chat under recovery does not deadlock", async () => {
    const three = otherPool(3);
    const store = new PostgresStore({
      pool: three,
      table: await freshTable(),
      persistenceFrequency: "step",
    });
    try {
      const ids = [await interrupted(store), await interrupted(store), await interrupted(store)];
      let answerAll = () => {};
      const answered = new Promise<void>((resolve) => (answerAll = resolve));
      script = scriptedModel([
        ...ids.map(() => async () => {
          await answered;
          return returns("finished");
        }),
        returns("hello again"),
      ]);
      const recovering = recoverInterrupted({ stores: [store], scanLimit: 10, concurrency: 3 });
      await eventually(() => script.requests.length === 3);

      const transaction = await three.connect();
      try {
        const opening = resume(ids[0] as string, { store });
        answerAll();
        const chat = (await opening) as RunningAgent;
        running.push(chat);
        expect(await chat.call("are you there?")).toEqual({ status: "ok", result: "hello again" });
        await chat.stop();
      } finally {
        transaction.release();
      }
      expect((await recovering).sort()).toEqual(ids.sort());
    } finally {
      await three.end();
    }
  });

  test("a claims connection that breaks is logged, and the next claim takes a fresh one", async () => {
    const name = `legion-claims-${crypto.randomUUID()}`;
    const broken = otherPool(2, name);
    const store = new PostgresStore({ pool: broken, table });
    const agentId = uniqueId();
    try {
      expect(await store.claim(agentId)).toBe(true);
      await database.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
        [name],
      );
      await eventually(() => warnings.length > 0);
      expect(warnings).toEqual([
        expect.stringContaining(`This process lost its claims on 1 agent ids in ${table}`),
      ]);
      expect(await there.claim(agentId)).toBe(true);
      await there.release(agentId);

      const next = uniqueId();
      expect(await store.claim(next)).toBe(true);
      expect(await there.claim(next)).toBe(false);
      await store.release(next);
      await store.release(agentId);
    } finally {
      await broken.end();
    }
  });
});
