import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { lookup } from "../../src/index.js";
import { createMcpServer } from "../../src/mcp/index.js";
import { migrate, PostgresRateLimiter, PostgresStore, rollback } from "../../src/postgres/index.js";
import { uniqueId } from "../support/stores.js";
import { MathAgent } from "../support/tools.js";
import { testPool, uniqueTable } from "./support.js";

const pool = await testPool();
const table = uniqueTable();

describe.skipIf(!pool)("an MCP server on Postgres", () => {
  const database = pool as pg.Pool;
  beforeAll(() => migrate(database, { table }));
  afterAll(async () => {
    await rollback(database, { table });
    await database.end();
  });

  test("a user's calls land in the store and count towards their maxEvals", async () => {
    const store = new PostgresStore({ pool: database, table });
    const limiter = new PostgresRateLimiter({ pool: database, table });
    const agentId = uniqueId("mcp:user");
    const mcp = createMcpServer({
      agent: MathAgent,
      name: "math",
      version: "1.0.0",
      session: () => ({
        store,
        agentId,
        rateLimit: {
          limiter,
          rules: [{ identity: { user: agentId }, policy: { windowMs: 60_000, maxEvals: 2 } }],
        },
      }),
    });
    const http = await mcp.listen(0);
    const client = new Client({ name: "test-host", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`),
      ),
    );
    const repl = async (code: string) => {
      const result = await client.callTool({ name: "repl", arguments: { code } });
      return {
        text: (result.content as { text: string }[])[0]?.text,
        isError: result.isError === true,
      };
    };

    try {
      expect((await repl("total = await MathTool.add(40, 2)")).isError).toBe(false);
      expect((await repl("return total + 1")).text).toContain("43");
      expect(await repl("return total + 2")).toEqual({
        isError: true,
        text: "Rate limit exceeded (maxEvals). Try again later.",
      });

      const stored = await store.get(agentId);
      expect(stored).toMatchObject({
        agent: "MathAgent",
        status: "idle",
        rateLimitMetadata: { user: agentId },
      });
      expect(stored?.usage?.map((entry) => entry.evals)).toEqual([1, 1]);
      expect(stored?.conversationState?.messages.map((entry) => entry.type)).toEqual([
        "assistant",
        "eval_result",
        "assistant",
        "eval_result",
      ]);
      expect(stored?.conversationState?.bindings).toEqual({ total: 42 });
    } finally {
      await client.close();
      lookup(agentId)?.kill();
      await mcp.close();
      await new Promise((resolve) => http.close(resolve));
    }
  });
});
