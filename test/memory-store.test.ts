import { describe, expect, test } from "vitest";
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

  test("bounds the agents a MemoryRateLimiter keeps on it", async () => {
    const store = new MemoryStore({ maxConversations: 2 });
    const limiter = new MemoryRateLimiter({ store });
    const rules = [{ identity: { ip: "1" }, policy: { windowMs: 60_000, maxAgents: 100 } }];
    for (const agentId of ["a", "b", "c", "d", "e"]) await limiter.enforce(agentId, rules);
    expect(await store.list(10)).toHaveLength(2);
  });

  test("refuses a maxConversations below one", () => {
    expect(() => new MemoryStore({ maxConversations: 0 })).toThrow("maxConversations");
  });
});
