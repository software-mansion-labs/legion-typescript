import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { javascriptSandbox, type SandboxTool } from "../src/index.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const snippet = /```js\n([\s\S]*?)```/.exec(readme)?.[1] ?? "";

function ordersTool(orders: { id: string; items: string[] }[]): SandboxTool {
  return {
    name: "OrdersTool",
    functions: {
      myOrders: async () => orders,
      track: (orderId: string) => `order ${orderId} shipped on Monday`,
    },
  };
}

const run = (tool: SandboxTool) =>
  javascriptSandbox.execute({
    code: snippet,
    tools: [tool],
    references: [],
    bindings: undefined,
    timeout: 10_000,
    maxMemory: 64_000_000,
    maxToolCalls: 1_000,
  });

describe("the README", () => {
  test("its script tracks the order holding a hoodie", async () => {
    expect(snippet).toContain("OrdersTool.myOrders()");
    const orders = [
      { id: "A-1", items: ["Mug"] },
      { id: "A-2", items: ["Socks", "Blue Hoodie"] },
    ];
    expect(await run(ordersTool(orders))).toMatchObject({
      ok: true,
      value: "order A-2 shipped on Monday",
    });
  });

  test("its script says so when no order holds a hoodie", async () => {
    expect(await run(ordersTool([{ id: "A-1", items: ["Mug"] }]))).toMatchObject({
      ok: true,
      value: "no hoodie in recent orders",
    });
  });

  test("uses hyphens, never em dashes", () => {
    expect(readme).not.toMatch(/[\u2014\u2013]/);
  });

  test("every setting in its table is a setting, with its real default", async () => {
    const { DEFAULT_CONFIG } = await import("../src/config.js");
    const rows = [...readme.matchAll(/^\| `(\w+)` \| `([^`]+)` \|/gm)].map((match) => [
      match[1] as string,
      match[2] as string,
    ]);
    expect(rows.length).toBeGreaterThan(10);
    for (const [name = "", shown = ""] of rows) {
      const actual = DEFAULT_CONFIG[name as keyof typeof DEFAULT_CONFIG];
      const expected = shown.startsWith('"')
        ? JSON.parse(shown)
        : shown === "Infinity"
          ? Number.POSITIVE_INFINITY
          : Number(shown.replaceAll("_", ""));
      expect(name === "toolDocs" ? "inline" : actual, name).toBe(expected);
    }
  });
});
