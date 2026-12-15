import { describe, expect, test, vi } from "vitest";
import { MemoryRateLimiter, MemoryStore, start } from "../src/index.js";
import { NoToolAgent } from "./support/tools.js";

describe("MemoryStore", () => {
  test("keeps maxConversations, dropping the one saved longest ago whose agent is not running", async () => {
    const store = new MemoryStore({ maxConversations: 3 });
    const live = await start(NoToolAgent, { store, agentId: "live" });
    await store.save({ agentId: "first" });
    await store.save({ agentId: "second" });
    await store.save({ agentId: "first", status: "idle" });
    await store.save({ agentId: "third" });

    const kept = (await store.list(10)).map((row) => row.agentId).sort();
    expect(kept).toEqual(["first", "live", "third"]);
    live.kill();
  });

  test("keeps what a MemoryRateLimiter still counts past maxConversations, and drops it once no window holds it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const store = new MemoryStore({ maxConversations: 2 });
      const limiter = new MemoryRateLimiter({ store });
      const rules = [{ identity: { ip: "1" }, policy: { windowMs: 60_000, maxAgents: 3 } }];
      for (const agentId of ["a", "b", "c"]) await limiter.enforce(agentId, rules);
      await store.save({ agentId: "unlimited" });
      expect((await store.list(10)).map((row) => row.agentId).sort()).toEqual([
        "a",
        "b",
        "c",
        "unlimited",
      ]);
      await expect(limiter.enforce("d", rules)).rejects.toThrow("maxAgents");

      vi.advanceTimersByTime(60_001);
      await store.save({ agentId: "later" });
      expect((await store.list(10)).map((row) => row.agentId).sort()).toEqual(["c", "later"]);
      await limiter.enforce("d", rules);
    } finally {
      vi.useRealTimers();
    }
  });

  test("starting other conversations does not reset a limit", async () => {
    const store = new MemoryStore({ maxConversations: 2 });
    const limiter = new MemoryRateLimiter({ store });
    const rules = [{ identity: { user: "mallory" }, policy: { windowMs: 3_600_000, maxEvals: 3 } }];
    for (let index = 0; index < 3; index++) await limiter.enforce("spent", rules, { evals: 1 });
    await expect(limiter.enforce("spent", rules, { evals: 1 })).rejects.toThrow("maxEvals");

    for (let index = 0; index < 10; index++) await store.save({ agentId: `other-${index}` });
    expect(await store.get("spent")).toBeDefined();
    expect(await store.list(10)).toHaveLength(2);
    await expect(limiter.enforce("fresh", rules, { evals: 1 })).rejects.toThrow("maxEvals");
  });

  test("a rule with maxRunningAgents alone keeps no conversation past maxConversations", async () => {
    const store = new MemoryStore({ maxConversations: 2 });
    const limiter = new MemoryRateLimiter({ store });
    const rules = [
      { identity: { user: "ada" }, policy: { windowMs: 86_400_000, maxRunningAgents: 1 } },
    ];
    for (let index = 0; index < 5; index++) {
      await limiter.enforce(`finished-${index}`, rules);
      await store.save({ agentId: `finished-${index}`, status: "idle" });
    }

    expect(await store.list(10)).toHaveLength(2);
  });

  test("refuses a maxConversations below one", () => {
    expect(() => new MemoryStore({ maxConversations: 0 })).toThrow("maxConversations");
  });
});
