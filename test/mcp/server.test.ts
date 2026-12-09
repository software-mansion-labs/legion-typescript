import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  agentTool,
  configure,
  defineAgent,
  defineTool,
  humanTool,
  javascriptSandbox,
  lookup,
  MemoryRateLimiter,
  MemoryStore,
  start,
  Telemetry,
  type TelemetryEvent,
  Vault,
} from "../../src/index.js";
import { createMcpServer, type McpServer, type McpServerOptions } from "../../src/mcp/index.js";
import { resultText, returns, scriptedModel } from "../support/scripted-model.js";
import { ClaimingStore, eventually, RecordingStore, sleep, uniqueId } from "../support/stores.js";
import { MathAgent, MathTool, NoToolAgent, SlowTool, VaultTool } from "../support/tools.js";

const warnings: string[] = [];
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  warnings.length = 0;
  configure({
    logger: {
      info() {},
      warn: (text) => void warnings.push(text),
      error: (text) => void warnings.push(text),
    },
  });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  configure({});
});

const CatalogTool = defineTool({
  name: "CatalogTool",
  description:
    "CatalogTool - the catalogue of The Mansion.\n\n- `price(item)` - the price of an item, in cents.",
  functions: { price: (item: string) => ({ item, cents: item.length * 100 }) },
});

const holding = new Map<string, number>();
const peaks = new Map<string, number>();
const HoldTool = defineTool({
  name: "HoldTool",
  description: "HoldTool - holds its evaluation open.\n\n- `hold(milliseconds)`",
  functions: {
    hold: async (milliseconds: number) => {
      const user = String(Vault.get("user"));
      holding.set(user, (holding.get(user) ?? 0) + 1);
      peaks.set(user, Math.max(peaks.get(user) ?? 0, holding.get(user) ?? 0));
      await sleep(milliseconds);
      holding.set(user, (holding.get(user) ?? 1) - 1);
    },
  },
});
const HoldingAgent = defineAgent({
  name: "HoldingAgent",
  description: "Holds its evaluation open.",
  tools: [HoldTool],
});

const Assistant = defineAgent({
  name: "Assistant",
  description: "Sales assistant for The Mansion catalogue.",
  tools: [CatalogTool, VaultTool, SlowTool],
});

interface Connected {
  client: Client;
  url: string;
  mcp: McpServer;
  call(
    name: string,
    parameters?: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;
  sessionId(): string | undefined;
  open(headers?: Record<string, string>): Promise<Connected>;
  terminate(): Promise<void>;
}

async function serve(
  options: Partial<McpServerOptions> = {},
  headers: Record<string, string> = {},
): Promise<Connected> {
  const mcp = createMcpServer({ agent: Assistant, name: "mansion", version: "1.0.0", ...options });
  const http = await mcp.listen(0);
  cleanups.push(
    () => new Promise((resolve) => http.close(resolve)),
    () => mcp.close(),
    () => http.closeAllConnections(),
  );
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  const open = async (extraHeaders: Record<string, string> = {}): Promise<Connected> => {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: extraHeaders },
    });
    const client = new Client({ name: "test-host", version: "0.0.1" });
    await client.connect(transport);
    cleanups.push(() => client.close().catch(() => {}));
    return {
      client,
      url,
      mcp,
      open,
      sessionId: () => transport.sessionId,
      terminate: () => transport.terminateSession(),
      async call(name, parameters = {}) {
        const result = await client.callTool({ name, arguments: parameters });
        const content = result.content as { type: string; text: string }[];
        return {
          text: content.map((part) => part.text).join("\n"),
          isError: result.isError === true,
        };
      },
    };
  };
  return open(headers);
}

function collect(prefix: string): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  cleanups.push(Telemetry.attach((event) => event.name.startsWith(prefix) && events.push(event)));
  return events;
}

const byUser: McpServerOptions["authenticate"] = (request) => {
  const user = request.headers["x-user"];
  return typeof user === "string" ? { token: user, clientId: user, scopes: [] } : undefined;
};

describe("the server a host sees", () => {
  test("reports the given name and version, and the agent's instructions", async () => {
    const { client, mcp } = await serve();
    expect(client.getServerVersion()).toMatchObject({ name: "mansion", version: "1.0.0" });
    expect(client.getInstructions()).toBe(mcp.instructions);
    expect(client.getServerCapabilities()).toMatchObject({ tools: {} });
  });

  test("exposes repl and help", async () => {
    const { client, mcp } = await serve();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual(["repl", "help"]);
    expect(tools[0]).toMatchObject({
      description: mcp.replDescription,
      inputSchema: { required: ["code"], properties: { code: { type: "string" } } },
    });
    expect(tools[1]?.inputSchema.properties).toHaveProperty("tool");
    expect(tools[1]?.description).toContain("Full reference for one of this server's tools");
  });

  test("the instructions describe the agent, its tools, the language and the repl tool", () => {
    const { instructions } = createMcpServer({
      agent: Assistant,
      name: "mansion",
      version: "1.0.0",
    });
    expect(instructions).toContain("Sales assistant for The Mansion catalogue.");
    expect(instructions).toContain("- `CatalogTool` - CatalogTool - the catalogue of The Mansion.");
    expect(instructions).toContain("- `Help` - ");
    expect(instructions).toContain("writing JavaScript code and running it with the `repl` tool");
    expect(instructions).toContain("call `help` with its name");
    expect(instructions).toContain("**Variables persist.**");
    expect(instructions).not.toContain("price(item)");
    expect(instructions.length).toBeLessThan(2048);
    expect(warnings).toEqual([]);
  });

  test('toolDocs: "inline" in the agent\'s settings embeds the tools, and binding scope changes what it says about variables', () => {
    const Inline = defineAgent({
      name: "InlineAssistant",
      description: "x",
      tools: [CatalogTool],
      toolDocs: "inline",
      bindingScope: "iteration",
    });
    const server = createMcpServer({
      agent: Inline,
      name: "inline",
      version: "1",
      instructionsBudget: Number.POSITIVE_INFINITY,
    });
    expect(server.instructions).toContain("### CatalogTool");
    expect(server.instructions).toContain("`price(item)` - the price of an item");
    expect(server.instructions).toContain("**Variables do not persist.**");
    expect(server.replDescription).toContain("Variables do not persist between calls.");
  });

  test("an agent's own systemPrompt is not used, and instructions can be replaced", () => {
    const Custom = defineAgent({
      name: "CustomMcpAgent",
      description: "Described here.",
      systemPrompt: "executor only",
    });
    expect(createMcpServer({ agent: Custom, name: "c", version: "1" }).instructions).toContain(
      "Described here.",
    );
    expect(
      createMcpServer({ agent: Custom, name: "c", version: "1", instructions: "Hand-written." })
        .instructions,
    ).toBe("Hand-written.");
  });

  test("the repl description carries the sandbox language, its rules, and whether variables persist", () => {
    const { replDescription } = createMcpServer({
      agent: Assistant,
      name: "mansion",
      version: "1.0.0",
    });
    expect(replDescription).toMatch(
      /^Run JavaScript code in this server's sandbox and see its result\./,
    );
    expect(replDescription).toContain("Global variables you assign persist across calls.");
    expect(replDescription).toContain("JavaScript rules:\n- `await` works at the top level");
    expect(replDescription).toContain("always `await` it");
    expect(replDescription).toContain(
      "`console`, `require`, `import`, `fetch`, `process` and timers are not available",
    );
    expect(replDescription.length).toBeLessThan(2048);
  });

  test("the request timeout is the sandbox timeout plus thirty seconds, unless given", () => {
    const options = { name: "t", version: "1" };
    expect(createMcpServer({ agent: Assistant, ...options }).requestTimeout).toBe(90_000);
    const Quick = defineAgent({ name: "QuickAgent", description: "x", sandboxTimeout: 5_000 });
    expect(createMcpServer({ agent: Quick, ...options }).requestTimeout).toBe(35_000);
    expect(
      createMcpServer({ agent: Quick, ...options, requestTimeout: 120_000 }).requestTimeout,
    ).toBe(120_000);

    const Unbounded = defineAgent({
      name: "UnboundedAgent",
      description: "x",
      sandboxTimeout: Number.POSITIVE_INFINITY,
    });
    expect(() => createMcpServer({ agent: Unbounded, ...options })).toThrow(
      "has no sandbox timeout",
    );
    expect(
      createMcpServer({ agent: Unbounded, ...options, requestTimeout: 1_000 }).requestTimeout,
    ).toBe(1_000);
  });

  test("warns when the instructions or the repl description exceed the budget, naming what the host stops reading", () => {
    createMcpServer({ agent: Assistant, name: "mansion", version: "1", instructionsBudget: 300 });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(
      /server instructions are \d+ characters, and hosts that cap them at 300 \(Claude Code does\) stop reading after "\.\.\..+"/,
    );
    expect(warnings[0]).toContain("That drops the sections: Who you are, Available Tools.");
    expect(warnings[1]).toContain("repl tool description is");

    warnings.length = 0;
    createMcpServer({
      agent: Assistant,
      name: "mansion",
      version: "1",
      instructionsBudget: Number.POSITIVE_INFINITY,
    });
    createMcpServer({
      agent: Assistant,
      name: "mansion",
      version: "1",
      instructionsBudget: 100_000,
    });
    expect(warnings).toEqual([]);
  });

  test("refuses an agent that runs another sandbox", () => {
    const Elsewhere = defineAgent({
      name: "ElsewhereAgent",
      description: "x",
      sandbox: { ...javascriptSandbox, language: "Other" },
    });
    expect(() => createMcpServer({ agent: Elsewhere, name: "e", version: "1" })).toThrow(
      "an MCP server serves agents on the built-in sandbox only; ElsewhereAgent runs Other",
    );
  });
});

describe("help", () => {
  test("with no tool lists every tool with a summary, with a name returns its reference, with an unknown one the list", async () => {
    const host = await serve();

    const index = await host.call("help");
    expect(index).toMatchObject({ isError: false });
    expect(index.text).toContain("- `CatalogTool` - CatalogTool - the catalogue of The Mansion.");

    expect((await host.call("help", { tool: "CatalogTool" })).text).toBe(
      "### CatalogTool\n\n````\nCatalogTool - the catalogue of The Mansion.\n\n- `price(item)` - the price of an item, in cents.\n````",
    );
    expect((await host.call("help", { tool: "Nope" })).text).toBe(
      `No tool named "Nope". Tools:\n${index.text}`,
    );
  });

  test("answers from the agent's docs without starting the session's agent, and is no evaluation", async () => {
    const lifecycle = collect("agent.started");
    const evaluations = collect("sandbox.eval");
    const host = await serve();
    await host.call("help", { tool: "CatalogTool" });

    expect(lifecycle).toEqual([]);
    expect(evaluations).toEqual([]);
  });

  test("a rate-limited session still reads it", async () => {
    const store = new MemoryStore();
    const limiter = new MemoryRateLimiter({ store });
    const host = await serve({
      session: () => ({
        store,
        agentId: uniqueId(),
        rateLimit: {
          limiter,
          rules: [{ identity: {}, policy: { windowMs: 60_000, maxEvals: 0 } }],
        },
      }),
    });

    expect((await host.call("repl", { code: "return 1" })).isError).toBe(true);
    expect((await host.call("help")).isError).toBe(false);
  });

  test("is a call span naming the tool, with the agent id once the session has one", async () => {
    const spans = collect("mcp.call.stop");
    const host = await serve();

    await host.call("help", { tool: "CatalogTool" });
    await host.call("repl", { code: "return 1" });
    await host.call("help");

    expect(spans[0]?.metadata).toMatchObject({
      agent: "Assistant",
      sessionId: host.sessionId(),
      tool: "CatalogTool",
      success: true,
    });
    expect(spans[0]?.metadata.agentId).toBeUndefined();
    expect(spans[2]?.metadata).toMatchObject({ tool: null, agentId: spans[1]?.metadata.agentId });
    expect(spans[1]?.metadata.agentId).toBeTypeOf("string");
  });
});

describe("tools that are not served over MCP", () => {
  const Delegating = defineAgent({
    name: "DelegatingAssistant",
    description: "Delegates and asks.",
    tools: [CatalogTool, agentTool({ agents: [NoToolAgent] }), humanTool({ handler: () => "yes" })],
  });

  test("are left out of the instructions, help and repl", async () => {
    const host = await serve({ agent: Delegating });

    expect(host.mcp.instructions).toContain("`CatalogTool`");
    expect(host.mcp.instructions).not.toMatch(/AgentTool|HumanTool/);
    expect((await host.call("help")).text).not.toMatch(/AgentTool|HumanTool/);
    expect((await host.call("help", { tool: "AgentTool" })).text).toContain(
      'No tool named "AgentTool"',
    );

    const result = await host.call("repl", {
      code: "return [typeof AgentTool, typeof HumanTool, typeof NoToolAgent, typeof CatalogTool, await Help.help()]",
    });
    expect(result.text).toContain('"undefined",\n  "undefined",\n  "undefined",\n  "object"');
    expect(result.text).not.toMatch(/AgentTool -|HumanTool -/);
  });

  test("a named agent started elsewhere with them serves calls without them, and keeps them", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("shared");
    const agent = await start(Delegating, {
      store,
      agentId,
      model: scriptedModel([returns("chat answer")]),
    });
    cleanups.push(() => agent.kill());
    const host = await serve({ agent: Delegating, session: () => ({ agentId, store }) });

    expect((await host.call("repl", { code: "return typeof AgentTool" })).text).toContain(
      '"undefined"',
    );
    expect(await agent.eval("return typeof AgentTool")).toMatchObject({
      text: expect.stringContaining('"object"'),
    });
  });
});

describe("a named agent started elsewhere", () => {
  test("is refused while it runs another definition or another sandbox", async () => {
    const store = new MemoryStore();
    const otherDefinition = await start(MathAgent, {
      store,
      agentId: uniqueId("other-definition"),
    });
    const otherSandbox = await start(Assistant, {
      store,
      agentId: uniqueId("other-sandbox"),
      sandbox: { ...javascriptSandbox, language: "Other" },
    });
    cleanups.push(
      () => otherDefinition.kill(),
      () => otherSandbox.kill(),
    );

    let agentId = otherDefinition.id;
    const host = await serve({ session: () => ({ agentId, store }) });
    expect(await host.call("repl", { code: "return 1" })).toEqual({
      isError: true,
      text: "This call requires Assistant; the agent it reached is MathAgent",
    });

    agentId = otherSandbox.id;
    expect(await host.call("repl", { code: "return 1" })).toEqual({
      isError: true,
      text: "This call requires the JavaScript sandbox; Assistant runs Other",
    });
    expect(otherDefinition.messages).toHaveLength(1);
  });

  test("is not taken over from the store once it stopped", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("stopped");
    const agent = await start(MathAgent, { store, agentId });
    await agent.eval("x = 1");
    await agent.stop();

    const host = await serve({ session: () => ({ agentId, store }) });
    expect(await host.call("repl", { code: "return x" })).toEqual({
      isError: true,
      text: "This session's agent id holds a conversation of MathAgent, not Assistant",
    });
    expect(lookup(agentId)).toBeUndefined();
  });

  test("whose turn another process is running is answered with a tool error", async () => {
    const store = new ClaimingStore();
    const agentId = uniqueId("claimed");
    store.heldElsewhere.add(agentId);

    const host = await serve({ session: () => ({ agentId, store }) });
    expect(await host.call("repl", { code: "return 1" })).toEqual({
      isError: true,
      text: "Another process is running a turn of this session's conversation, so its agent could not start here; send the call again once that turn is over.",
    });
    expect(lookup(agentId)).toBeUndefined();
  });

  test("a session that names another sandbox is answered with a tool error", async () => {
    const host = await serve({
      session: () => ({ sandbox: { ...javascriptSandbox, language: "Other" } }),
    });
    expect(await host.call("repl", { code: "return 1" })).toEqual({
      isError: true,
      text: "an MCP server serves agents on the built-in sandbox only; this session names Other",
    });
    await expect((await host.open()).call("help")).resolves.toMatchObject({ isError: false });
  });
});

describe("anonymous sessions", () => {
  test("a session's first call starts its agent, later calls keep its variables", async () => {
    const lifecycle = collect("agent.started");
    const host = await serve();

    expect(
      await host.call("repl", { code: "total = (await CatalogTool.price('mug')).cents" }),
    ).toEqual({
      isError: false,
      text: `${resultText("300")}\nAvailable variables: \`total\``,
    });
    expect((await host.call("repl", { code: "return total * 2" })).text).toContain("600");
    expect(lifecycle).toHaveLength(1);
  });

  test("sessions do not share variables", async () => {
    const first = await serve();
    const second = await first.open();

    await first.call("repl", { code: "mine = 'first'" });
    expect((await second.call("repl", { code: "return typeof mine" })).text).toContain(
      '"undefined"',
    );
    expect(first.sessionId()).not.toBe(second.sessionId());
  });

  test("a sandbox error comes back as a tool error the model can read", async () => {
    const host = await serve();
    expect(await host.call("repl", { code: "return (" })).toMatchObject({
      isError: true,
      text: expect.stringContaining("SyntaxError"),
    });
    expect(await host.call("repl", { code: "throw new Error('boom')" })).toEqual({
      isError: true,
      text: "Error: boom (line 1)",
    });
    expect(await host.call("repl", { code: "require('node:fs')" })).toMatchObject({
      isError: true,
      text: expect.stringContaining("is sandboxed"),
    });
    expect(await host.call("repl")).toEqual({
      isError: true,
      text: "repl takes the code to run as `code`",
    });
    expect(await host.call("nope")).toEqual({ isError: true, text: "Unknown tool: nope" });
  });

  test("the agent stops with the session, mid-call or not", async () => {
    const spans = collect("mcp.call.start");
    const host = await serve();
    await host.call("repl", { code: "x = 1" });
    const agentId = spans[0]?.metadata.agentId as string;
    expect(lookup(agentId)?.running).toBe(true);

    await host.terminate();
    await eventually(() => lookup(agentId) === undefined);

    const busy = await host.open();
    const hanging = busy
      .call("repl", { code: "return SlowTool.wait(30000)" })
      .catch(() => "failed");
    await eventually(() => spans.length === 2);
    const busyAgentId = spans[1]?.metadata.agentId as string;
    await sleep(50);
    await busy.terminate();
    await eventually(() => lookup(busyAgentId) === undefined);
    void hanging;
  });

  // Store reads take a while, so a start overlaps what comes after it.
  class SlowStore extends MemoryStore {
    override async get(agentId: string) {
      await sleep(200);
      return super.get(agentId);
    }
  }

  test("concurrent first calls of a session share one agent", async () => {
    const started = collect("agent.started");
    const store = new SlowStore();
    const host = await serve({ session: () => ({ store }) });
    await Promise.all([
      host.call("repl", { code: "first = 1" }),
      host.call("repl", { code: "second = 2" }),
      host.call("repl", { code: "third = 3" }),
    ]);

    expect(started).toHaveLength(1);
    expect((await host.call("repl", { code: "return [first, second, third]" })).text).toContain(
      "1,\n  2,\n  3",
    );
  });

  test("an agent whose session closed while it started is stopped", async () => {
    const started = collect("agent.started");
    const host = await serve({ session: () => ({ store: new SlowStore() }) });
    const call = host.call("repl", { code: "x = 1" }).catch(() => "failed");
    await sleep(50);
    await host.terminate();
    void call;

    await eventually(() => started.length === 1);
    await eventually(() => lookup(started[0]?.metadata.agentId as string) === undefined);
  });

  test("keeps the last 40 messages, and 1 MB of variables unless the agent sets it", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("mcp:history");
    const host = await serve({ session: () => ({ store, agentId }) });
    cleanups.push(() => lookup(agentId)?.kill());
    for (let step = 0; step < 25; step++) await host.call("repl", { code: `step = ${step}` });

    expect(lookup(agentId)?.messages).toHaveLength(41);
    const usage = (await store.get(agentId))?.usage ?? [];
    expect(usage.filter((entry) => entry.messageIndex === null)).toHaveLength(5);
    expect(usage.at(-1)?.messageIndex).toBe(38);
    expect((await store.get(agentId))?.conversationState?.messages).toHaveLength(40);

    expect(
      (await host.call("repl", { code: 'kept = "x".repeat(2_000_000); return 1' })).text,
    ).toContain("over the 1000000 byte limit");
    const Roomy = defineAgent({
      name: "RoomyAssistant",
      description: "Keeps a lot.",
      maxBindingsBytes: 5_000_000,
    });
    const roomy = await serve({ agent: Roomy });
    expect(
      (await roomy.call("repl", { code: 'kept = "x".repeat(2_000_000); return 1' })).text,
    ).toContain("Code executed successfully");
  });

  test("the agent stops when the server closes, and with an idle session", async () => {
    const spans = collect("mcp.call.start");
    const host = await serve({ sessionIdleTimeout: 150 });
    await host.call("repl", { code: "x = 1" });
    const agentId = spans[0]?.metadata.agentId as string;

    await eventually(() => lookup(agentId) === undefined);
    await expect(host.call("repl", { code: "return x" })).rejects.toThrow(/Session not found|404/);

    const other = await host.open();
    await other.call("repl", { code: "y = 1" });
    const otherId = spans.at(-1)?.metadata.agentId as string;
    await host.mcp.close();
    expect(lookup(otherId)).toBeUndefined();
  });

  test("every call is a span naming the session and the agent it ran in, wrapping the eval", async () => {
    const events = collect("");
    const host = await serve();
    await host.call("repl", { code: "return 1" });
    await host.call("repl", { code: "throw new Error('no')" });

    const names = events
      .map((event) => event.name)
      .filter((name) => name.startsWith("mcp.") || name.startsWith("sandbox."));
    expect(names).toEqual([
      "mcp.call.start",
      "sandbox.eval.start",
      "sandbox.eval.stop",
      "mcp.call.stop",
      "mcp.call.start",
      "sandbox.eval.start",
      "sandbox.eval.stop",
      "mcp.call.stop",
    ]);
    const stops = events.filter((event) => event.name === "mcp.call.stop");
    expect(stops[0]?.metadata).toMatchObject({
      agent: "Assistant",
      sessionId: host.sessionId(),
      code: "return 1",
      success: true,
    });
    expect(stops[1]?.metadata).toMatchObject({ success: false, error: "Error: no (line 1)" });
    expect(stops[0]?.metadata.agentId).toBe(
      events.find((event) => event.name === "sandbox.eval.start")?.metadata.agentId,
    );
  });

  test("a session whose agent may not start gets a tool error and no agent", async () => {
    const limiter = new MemoryRateLimiter();
    const lifecycle = collect("agent.started");
    const host = await serve({
      session: () => ({
        rateLimit: {
          limiter,
          rules: [{ identity: { ip: "203.0.113.42" }, policy: { windowMs: 60_000, maxAgents: 0 } }],
        },
      }),
    });

    expect(await host.call("repl", { code: "return 1" })).toEqual({
      isError: true,
      text: "Rate limit exceeded (maxAgents). Try again later.",
    });
    expect(lifecycle).toEqual([]);
  });
});

describe("named sessions", () => {
  test("session picks the agent from the call's auth, whatever the MCP session", async () => {
    const store = new MemoryStore();
    const options: Partial<McpServerOptions> = {
      authenticate: byUser,
      session: (call) => ({ store, agentId: `mcp:user:${call.auth?.clientId}` }),
    };
    const ada = await serve(options, { "x-user": "ada" });
    const adaAgain = await ada.open({ "x-user": "ada" });
    const grace = await ada.open({ "x-user": "grace" });
    cleanups.push(
      () => lookup("mcp:user:ada")?.kill(),
      () => lookup("mcp:user:grace")?.kill(),
    );

    await ada.call("repl", { code: "cart = ['mug']" });
    expect((await adaAgain.call("repl", { code: "return cart" })).text).toContain('"mug"');
    expect((await grace.call("repl", { code: "return typeof cart" })).text).toContain(
      '"undefined"',
    );
    expect(lookup("mcp:user:ada")?.running).toBe(true);
  });

  test("every call is saved as a step of the user's conversation, and counted", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("mcp:user");
    const host = await serve({ session: () => ({ store, agentId }) });
    cleanups.push(() => lookup(agentId)?.kill());

    await host.call("repl", { code: "x = 1" });
    await host.call("repl", { code: "throw new Error('no')" });

    const stored = await store.get(agentId);
    expect(stored).toMatchObject({ agent: "Assistant", status: "idle" });
    expect(stored?.conversationState?.messages.map((entry) => entry.type)).toEqual([
      "assistant",
      "eval_result",
      "assistant",
      "error",
    ]);
    expect(stored?.conversationState?.bindings).toEqual({ x: 1 });
    expect(stored?.usage?.map((entry) => entry.evals)).toEqual([1, 1]);
  });

  test("a rate-limited call is a tool error and leaves no step behind", async () => {
    const store = new MemoryStore();
    const limiter = new MemoryRateLimiter({ store });
    const agentId = uniqueId("mcp:user");
    const host = await serve({
      session: () => ({
        store,
        agentId,
        rateLimit: {
          limiter,
          rules: [{ identity: { user: agentId }, policy: { windowMs: 60_000, maxEvals: 2 } }],
        },
      }),
    });
    cleanups.push(() => lookup(agentId)?.kill());

    expect((await host.call("repl", { code: "return 1" })).isError).toBe(false);
    expect((await host.call("repl", { code: "return 2" })).isError).toBe(false);
    expect(await host.call("repl", { code: "return 3" })).toEqual({
      isError: true,
      text: "Rate limit exceeded (maxEvals). Try again later.",
    });
    expect((await store.get(agentId))?.conversationState?.messages).toHaveLength(4);
  });

  test("the vault follows every call, and the call that starts a shared agent leaves none behind", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("shared");
    const host = await serve(
      {
        authenticate: byUser,
        session: (call) => ({ store, agentId, vault: { currentUser: call.auth?.clientId } }),
      },
      { "x-user": "ada" },
    );
    const grace = await host.open({ "x-user": "grace" });
    cleanups.push(() => lookup(agentId)?.kill());

    expect(
      (await host.call("repl", { code: "return VaultTool.read('currentUser')" })).text,
    ).toContain('"ada"');
    expect(
      (await grace.call("repl", { code: "return VaultTool.read('currentUser')" })).text,
    ).toContain('"grace"');
    expect(
      (await host.call("repl", { code: "return VaultTool.read('currentUser')" })).text,
    ).toContain('"ada"');
    expect(await lookup(agentId)?.eval("return VaultTool.read('currentUser')")).toMatchObject({
      text: expect.stringContaining("null"),
    });
  });

  test("a shared agent's calls read the vault a middleware set for each request", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("team");
    const mcp = createMcpServer({
      agent: Assistant,
      name: "mansion",
      version: "1.0.0",
      authenticate: byUser,
      session: () => ({ store, agentId }),
    });
    const http = createServer((request, response) => {
      Vault.run({ currentUser: request.headers["x-user"] }, () =>
        mcp.handleRequest(request, response),
      );
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise((resolve) => http.close(resolve)),
      () => mcp.close(),
      () => http.closeAllConnections(),
      () => lookup(agentId)?.kill(),
    );
    const url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
    const ask = async (user: string) => {
      const client = new Client({ name: "test-host", version: "0.0.1" });
      await client.connect(
        new StreamableHTTPClientTransport(url, { requestInit: { headers: { "x-user": user } } }),
      );
      cleanups.push(() => client.close().catch(() => {}));
      const result = await client.callTool({
        name: "repl",
        arguments: { code: "return VaultTool.read('currentUser')" },
      });
      return (result.content as { text: string }[])[0]?.text;
    };

    expect(await ask("ada")).toContain('"ada"');
    expect(await ask("bob")).toContain('"bob"');
  });

  test("concurrent sessions on one agent serialise, and every step is kept", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("shared");
    const first = await serve({ session: () => ({ store, agentId }) });
    const others = await Promise.all([first.open(), first.open(), first.open()]);
    cleanups.push(() => lookup(agentId)?.kill());

    await first.call("repl", { code: "counter = 0" });
    const results = await Promise.all(
      [first, ...others].map((host) =>
        host.call("repl", {
          code: "const seen = counter; await SlowTool.wait(20); counter = seen + 1; return counter",
        }),
      ),
    );

    expect(results.every((result) => !result.isError)).toBe(true);
    expect((await first.call("repl", { code: "return counter" })).text).toContain("4");
    expect((await store.get(agentId))?.conversationState?.messages).toHaveLength(12);
  });

  test("a call that times out behind a busy agent never runs", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("busy");
    const host = await serve({ session: () => ({ store, agentId }), requestTimeout: 300 });
    const other = await host.open();
    cleanups.push(() => lookup(agentId)?.kill());

    await host.call("repl", { code: "ran = []" });
    const agent = lookup(agentId);
    const busy = agent?.eval("await SlowTool.wait(600); ran.push('chat'); ran = ran");
    const queued = await other.call("repl", { code: "ran.push('queued'); ran = ran" });
    await busy;

    expect(queued).toEqual({
      isError: true,
      text: "The call timed out after 300 ms and was stopped. What its tool calls already did stands, so check before running it again.",
    });
    expect((await host.call("repl", { code: "return ran" })).text).toContain('[\n  "chat"\n]');
  });

  test("an agent stopped for idleness continues from the store on the next call", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("idle");
    const host = await serve({ session: () => ({ store, agentId, idleTimeout: 80 }) });

    await host.call("repl", { code: "kept = 42" });
    await eventually(() => lookup(agentId) === undefined);
    expect((await host.call("repl", { code: "return kept" })).text).toContain("42");
    cleanups.push(() => lookup(agentId)?.kill());
  });

  test("a step that cannot be saved is a tool error and is forgotten", async () => {
    const store = new RecordingStore();
    const agentId = uniqueId("unsaved");
    const host = await serve({ session: () => ({ store, agentId }) });
    cleanups.push(() => lookup(agentId)?.kill());

    await host.call("repl", { code: "kept = 1" });
    store.failing = true;
    expect(await host.call("repl", { code: "lost = 2" })).toMatchObject({
      isError: true,
      text: expect.stringContaining("could not be saved"),
    });
    store.failing = false;
    expect((await host.call("repl", { code: "return [kept, typeof lost]" })).text).toContain(
      '"undefined"',
    );
  });

  test("a chat turn after a repl call continues the same conversation", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("mixed");
    const model = scriptedModel([returns("You have a mug in your cart.")]);
    const agent = await start(Assistant, { store, agentId, model, bindingScope: "conversation" });
    cleanups.push(() => agent.kill());
    const host = await serve({ session: () => ({ store, agentId }) });

    await host.call("repl", { code: "cart = ['mug']" });
    expect(await agent.call("what is in my cart?")).toEqual({
      status: "ok",
      result: "You have a mug in your cart.",
    });

    expect(model.requests[0]?.messages.map((entry) => entry.type)).toEqual([
      "system",
      "assistant",
      "eval_result",
      "user",
    ]);
    expect(model.requests[0]?.messages[2]?.content).toContain("Available variables: `cart`");
    expect((await host.call("repl", { code: "return cart.length" })).text).toContain("1");
  });
});

describe("the HTTP transport", () => {
  const post = (url: string, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw", version: "1" },
        },
      }),
    });

  test("a page on another site is refused, as under DNS rebinding", async () => {
    const { url } = await serve();
    const response = await post(url, { origin: "https://evil.example" });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(
      "Origin https://evil.example is not allowed; list it in allowedOrigins",
    );
    expect((await post(url, { origin: "null" })).status).toBe(403);
  });

  test("no Origin and localhost on any port are served, as CLI hosts and the MCP Inspector are", async () => {
    const { url } = await serve();
    expect((await post(url)).status).toBe(200);
    for (const origin of ["http://localhost:6274", "http://127.0.0.1:5173", "http://[::1]:3000"]) {
      expect((await post(url, { origin })).status, origin).toBe(200);
    }
    expect((await post(url, { origin: "http://localhost.evil.example" })).status).toBe(403);
  });

  test('a listed origin is served, and "any" serves every one', async () => {
    const listed = await serve({ allowedOrigins: ["https://app.example.com"] });
    expect((await post(listed.url, { origin: "https://app.example.com" })).status).toBe(200);
    expect((await post(listed.url, { origin: "https://app.example.com:8443" })).status).toBe(403);

    const any = await serve({ allowedOrigins: "any" });
    expect((await post(any.url, { origin: "https://anything.example" })).status).toBe(200);
  });

  test("authenticate answers 401 for a request it does not recognise, before any session exists", async () => {
    const { url, mcp } = await serve({ authenticate: byUser }, { "x-user": "ada" });
    void mcp;
    const response = await post(url);
    expect(response.status).toBe(401);
    expect((await post(url, { "x-user": "grace" })).status).toBe(200);
    expect(warnings).toEqual([]);
  });

  test("warns once when it serves without authentication", async () => {
    const host = await serve();
    await host.call("help");
    await host.open();
    expect(
      warnings.filter((text) => text.includes("serves HTTP without authentication")),
    ).toHaveLength(1);
  });

  test("requests without a session, or with one it does not know, are refused", async () => {
    const { url } = await serve();
    const noSession = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(noSession.status).toBe(400);

    const unknown = await post(url, { "mcp-session-id": "not-a-session" });
    expect(unknown.status).toBe(404);
    expect((await fetch(url.replace("/mcp", "/elsewhere"))).status).toBe(404);
  });

  test("caps the sessions open at once, in all and per principal, with 503", async () => {
    const { url } = await serve({ maxSessions: 2 });
    expect((await post(url)).status).toBe(200);
    const full = await post(url);
    expect(full.status).toBe(503);
    expect(await full.text()).toContain("as many sessions open as it may");

    const perUser = await serve(
      { authenticate: byUser, maxSessionsPerPrincipal: 1 },
      { "x-user": "ada" },
    );
    expect((await post(perUser.url, { "x-user": "ada" })).status).toBe(503);
    expect((await post(perUser.url, { "x-user": "grace" })).status).toBe(200);
  });

  test("an initialize the transport refuses leaves no session behind", async () => {
    const closes = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");
    cleanups.push(() => closes.mockRestore());
    const { url } = await serve();
    const before = closes.mock.calls.length;
    for (let index = 0; index < 3; index++) {
      expect((await post(url, { accept: "application/json" })).status).toBe(406);
    }
    expect(closes.mock.calls.length - before).toBe(3);
  });

  test("keeps at most 100 sessions open by default", async () => {
    const { url } = await serve();
    const opened = await Promise.all(Array.from({ length: 99 }, () => post(url)));
    expect(opened.map((response) => response.status)).toEqual(Array(99).fill(200));
    expect((await post(url)).status).toBe(503);
  });

  test("one principal's calls hold at most half the evaluation slots", async () => {
    configure({ logger: { info() {}, warn() {}, error() {} }, maxConcurrentEvaluations: 2 });
    const ada = await serve(
      {
        agent: HoldingAgent,
        authenticate: byUser,
        session: (call) => ({ vault: { user: call.auth?.clientId } }),
      },
      { "x-user": "ada" },
    );
    const hosts = [ada, await ada.open({ "x-user": "ada" }), await ada.open({ "x-user": "grace" })];
    const results = await Promise.all(
      hosts.map((host) => host.call("repl", { code: "await HoldTool.hold(150); return 1" })),
    );

    expect(results.map((result) => result.isError)).toEqual([false, false, false]);
    expect(Object.fromEntries(peaks)).toEqual({ ada: 1, grace: 1 });
  });

  test("a session answers only the principal that opened it", async () => {
    const host = await serve({ authenticate: byUser }, { "x-user": "ada" });
    const list = (user: string) =>
      fetch(host.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": host.sessionId() as string,
          "mcp-protocol-version": "2025-06-18",
          "x-user": user,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });

    expect((await list("grace")).status).toBe(404);
    expect((await list("ada")).status).toBe(200);
  });

  test("a session that throws refuses the call, and starts no agent", async () => {
    const host = await serve(
      {
        authenticate: byUser,
        principal: (auth) => auth?.extra?.userId as string | undefined,
        session: (call) => {
          const userId = call.auth?.extra?.userId;
          if (userId === undefined) throw new Error("the token names no user");
          return { agentId: `mcp:user:${userId}`, store: new MemoryStore() };
        },
      },
      { "x-user": "ada" },
    );
    await expect(host.call("repl", { code: "return 1" })).rejects.toThrow(
      "the token names no user",
    );
    expect(lookup("mcp:user:undefined")).toBeUndefined();
  });

  test("tools read what session put in the vault, through the real transport", async () => {
    const host = await serve(
      {
        authenticate: byUser,
        session: (call) => ({
          vault: { currentUser: call.auth?.clientId, agent: call.headers["user-agent"] },
        }),
      },
      { "x-user": "ada" },
    );
    expect(
      (await host.call("repl", { code: "return VaultTool.read('currentUser')" })).text,
    ).toContain('"ada"');
  });

  test("gives up on a call after the request timeout and stops it", async () => {
    const host = await serve({ requestTimeout: 200 });
    const started = Date.now();
    const result = await host.call("repl", { code: "return SlowTool.wait(30000)" });

    expect(result).toMatchObject({
      isError: true,
      text: expect.stringContaining("The call timed out after 200 ms"),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await host.call("repl", { code: "return 'still here'" })).text).toContain("still here");
  });
});

test("serves one session over any transport, as it does over stdio", async () => {
  const lifecycle = collect("agent.st");
  const mcp = createMcpServer({ agent: Assistant, name: "mansion", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "stdio-host", version: "0.0.1" });
  await client.connect(clientTransport);

  const call = async (code: string) => {
    const result = await client.callTool({ name: "repl", arguments: { code } });
    return (result.content as { text: string }[])[0]?.text;
  };
  expect(client.getInstructions()).toBe(mcp.instructions);
  expect(await call("kept = (await CatalogTool.price('mug')).cents")).toContain("300");
  expect(await call("return kept + 1")).toContain("301");
  expect(warnings).toEqual([]);

  await client.close();
  await eventually(() => lifecycle.length === 2);
  expect(lifecycle.map((event) => event.name)).toEqual(["agent.started", "agent.stopped"]);
});

test("an agent that runs no code refuses every repl call", async () => {
  const ReadOnly = defineAgent({
    name: "ReadOnlyMcpAgent",
    description: "Only answers.",
    actionTypes: ["return", "done"],
    tools: [MathTool],
  });
  const host = await serve({ agent: ReadOnly });
  expect(await host.call("repl", { code: "return 1" })).toEqual({
    isError: true,
    text: "ReadOnlyMcpAgent runs no code: its actionTypes allow no evaluation",
  });
});
