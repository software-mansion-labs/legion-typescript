# Legion for TypeScript

[![CI](https://github.com/software-mansion-labs/legion-typescript/actions/workflows/ci.yml/badge.svg)](https://github.com/software-mansion-labs/legion-typescript/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/@swmansion/legion.svg)](https://github.com/software-mansion-labs/legion-typescript/blob/main/LICENSE)
[![Version](https://img.shields.io/npm/v/@swmansion/legion.svg)](https://www.npmjs.com/package/@swmansion/legion)

Legion is a TypeScript runtime for AI agents that live inside your Node.js application and get things done by writing code. It's a port of [Legion for Elixir](https://github.com/software-mansion/legion).

You give an agent some of your functions as tools. When it gets a task, the agent reads the tools' source, writes a JavaScript snippet, runs it in a sandbox, looks at the result and keeps going until the task is done. One step can loop and branch over your data instead of making an LLM round trip per tool call. [Anthropic on why code execution beats tool calling](https://www.anthropic.com/engineering/code-execution-with-mcp).

You can run an agent two ways:

- **In your app.** Your code hands the agent a task, and Legion calls the LLM, runs the code it writes and gives you the answer.
- **Over MCP.** Claude Code, Cursor or another MCP client connects to your app. Its model writes the code and Legion runs it in the agent's sandbox, so your app needs no API key.

Both share your tools, the sandbox, persistence and rate limits.

Legion isn't a coding agent - it won't edit your codebase. Use Claude Code or Codex for that.

## Installation

```sh
npm install @swmansion/legion
```

Legion needs Node.js 22 or newer; Bun, Deno, browsers and edge runtimes are not supported. The default model is `openai:gpt-5.6-luna`, which reads `OPENAI_API_KEY` from the environment.

## Usage

### In your app

Wrap the functions you want the agent to use in a tool:

```ts
// orders-tool.ts
import { defineTool, Vault } from "@swmansion/legion";
import { listOrders, trackOrder } from "./orders.js";

export const OrdersTool = defineTool({
  name: "OrdersTool",
  functions: {
    /** The signed-in customer's orders, newest first */
    async myOrders() {
      const orders = await listOrders(Vault.fetch("currentUser"));
      return orders.map((order) => ({ id: order.id, items: order.items.map((item) => item.name) }));
    },

    /** Carrier tracking status of one of the customer's orders */
    track: (orderId: string) => trackOrder(Vault.fetch("currentUser"), orderId),
  },
});
```

Give the tool to an agent. The agent's `description` is its job description:

```ts
import { defineAgent } from "@swmansion/legion";
import { OrdersTool } from "./orders-tool.js";

export const SupportAgent = defineAgent({
  name: "SupportAgent",
  description: "Helps a signed-in customer with their orders.",
  tools: [OrdersTool],
});
```

Run it for the customer who's asking. Your tools find them in the `Vault`:

```ts
import { execute, Vault } from "@swmansion/legion";

const outcome = await Vault.run({ currentUser: user }, () =>
  execute(SupportAgent, "Where's the hoodie I ordered last week?"),
);
//=> { status: "ok", result: "It shipped on Monday and should arrive tomorrow." }
```

To answer, the agent read the tool's source, then wrote and ran this:

```js
const orders = await OrdersTool.myOrders();
const hoodie = orders.find((order) => order.items.some((item) => /hoodie/i.test(item)));
return hoodie ? await OrdersTool.track(hoodie.id) : "no hoodie in recent orders";
```

A turn that a limit stops - too many iterations, too many failures in a row, or a rate limit - ends in `{ status: "cancel", reason }` instead. A setup problem no retry can fix, such as a missing API key or a `provider:model` Legion can't resolve, makes the call reject with that error.

### Over MCP

Serve the same agent to MCP clients. MCP support needs the optional `@modelcontextprotocol/sdk` package next to Legion (`npm install @modelcontextprotocol/sdk`):

```ts
import { createMcpServer } from "@swmansion/legion/mcp";

const mcp = createMcpServer({ agent: SupportAgent, name: "my_app", version: "1.0.0" });

await mcp.listen(4000);
// or mount it in an HTTP app you already have:
// app.all("/mcp", (request, response) => mcp.handleRequest(request, response, request.body));
```

Add `http://localhost:4000/mcp` to your client as an HTTP server. Its model gets two tools: `help` to read your tools' source, and `repl` to run JavaScript in the agent's sandbox. For a stdio server, pass the SDK's `StdioServerTransport` to `mcp.connect()`.

Before you expose it, add authorization. Until then, tools see no user and anyone who reaches the endpoint can run code in your sandbox:

```ts
createMcpServer({
  agent: SupportAgent,
  name: "my_app",
  version: "1.0.0",
  // Return who is calling, or undefined to answer 401.
  authenticate: (request) => verifyBearerToken(request.headers.authorization),
  // Who owns a session: the user, so their sessions outlive a token refresh.
  principal: (auth) => auth?.extra?.userId as string | undefined,
  // Which agent the call belongs to, and what its tools read from the Vault.
  session: (call) => {
    const userId = call.auth?.extra?.userId;
    if (userId === undefined) throw new Error("the token names no user");
    return { agentId: `mcp:user:${userId}`, store, vault: { currentUser: call.auth?.extra?.user } };
  },
});
```

Calls under one `agentId` share one agent and its variables, so key it on the user, never on `call.auth.clientId`, which all users of a client app share. With several processes, send each `agentId`'s calls to one process: `repl` steps aren't locked across processes the way model turns are, so two processes would overwrite each other's steps.

## Features

- **Tools.** `defineTool` turns functions into a tool. The agent reads the file that defines it, types and doc comments included, so there's no schema to keep in sync. After a build it reads that file through its source map when the original is there, otherwise the compiled functions and their doc comments. Usually the model sees the whole file, so give each tool a file of its own and keep it a small facade that returns plain data.
- **Sandbox.** Agents write JavaScript that runs in [QuickJS](https://github.com/quickjs-ng/quickjs) compiled to WebAssembly, each evaluation in a fresh VM on its own worker thread with limits on time, memory and tool calls. The code gets no `process`, modules, network or timers. Your tools are the only way out.
- **Authorization.** Tools read the current user from `Vault` and authorize each call themselves, as a route handler would. Generated code can't read or change `Vault`, so it can't act as someone else or get at credentials kept there. It still picks the arguments, so check them: `track(orderId)` above passes the user along so `trackOrder` can refuse someone else's order.
- **Long-lived agents.** `start(agent)` starts an agent that keeps its conversation across `agent.call(message)` until `agent.stop()` or an `AbortSignal` ends it. Pass per-request values, like the signed-in user, with each call: `agent.call(message, { vault })`.
- **Sub-agents.** With `agentTool({ agents })`, an agent's code hands subtasks to other agents, one at a time or in parallel. To split the work in your own code rather than leave it to the LLM, `parallel` runs several agents at once and `pipeline` feeds each agent's answer to the next. `humanTool({ handler })` lets an agent ask a person mid-task.
- **Persistence.** Pass a `store` and an `agentId`, and the conversation is saved and continued on the next start. `MemoryStore` ships in the core, and `PostgresStore` comes from `@swmansion/legion/postgres`. `resume(agentId)` brings an agent back after a crash or deploy, and `recoverInterrupted` does it for every interrupted run at boot. Vault values aren't saved, so give `recoverInterrupted` a `startOptions` function that returns each agent's `vault`. If the store can't save the end of a turn, recovery can run that turn again.
- **Rate limiting.** Each user, IP or tenant gets caps on agents, tokens and code evaluations per time window, and on concurrent turns. A turn is checked before it runs, so a denied one never reaches the LLM. See `MemoryRateLimiter` and `PostgresRateLimiter`.
- **Eval guard.** An `evalGuard` sees every snippet before it runs and can refuse it. `llmGuard({ policy })` writes one from a policy in plain language.
- **Images and files.** Send them to an agent with `image()`, `imageUrl()` and `file()`.
- **Observability.** `Telemetry.attach` receives an event for every turn, model request, evaluation and MCP call, and `Telemetry.attachDefaultLogger()` logs them in a readable form.

Each export's doc comment covers the details, such as running several processes on one Postgres store or what an MCP session keeps.

## Configuration

Defaults for all agents go in `configure`, each agent can override them in its definition, and each run in its options:

```ts
import { configure, defineAgent, execute } from "@swmansion/legion";

configure({ model: "openai:gpt-5.6-luna", maxIterations: 10, store });

const ResearchAgent = defineAgent({
  name: "ResearchAgent",
  description: "Researches a topic.",
  model: "google:gemini-3.5-flash",
  maxIterations: 5,
});

await execute(ResearchAgent, "What changed in Node 22?", { sandboxTimeout: 120_000 });
```

`model` is a `provider:model` string, resolved through the [AI SDK](https://ai-sdk.dev) provider package of that name. `@ai-sdk/openai` comes with Legion. For `anthropic:` or `google:`, install `@ai-sdk/anthropic` or `@ai-sdk/google`. `registerProvider(name, provider)` adds any provider Legion can't import itself. `model` can also be an AI SDK model object, for [local models](https://ai-sdk.dev/providers/openai-compatible-providers) and custom settings.

| Setting | Default | |
| --- | --- | --- |
| `model` | `"openai:gpt-5.6-luna"` | |
| `maxIterations` | `10` | successful execution steps per turn |
| `maxRetries` | `3` | consecutive failures before a turn gives up |
| `sandboxTimeout` | `60_000` | milliseconds per evaluation, tool calls included |
| `sandboxMaxMemory` | `256_000_000` | bytes per evaluation |
| `maxToolCalls` | `1_000` | tool calls per evaluation |
| `thinkingTimeout` | `300_000` | milliseconds per model request |
| `bindingScope` | `"turn"` | how long the code's variables live: `"iteration"`, `"turn"` or `"conversation"` |
| `maxMessageLength` | `40_000` | bytes of one message; longer text is truncated |
| `maxBindingsBytes` | `10_000_000` | bytes of variables kept between evaluations |
| `idleTimeout` | `Infinity` | milliseconds without a call before a started agent stops |
| `maxSubAgents` | `10` | sub-agents one agent runs at once |
| `subAgentIdleTimeout` | `1_800_000` | milliseconds before an unused sub-agent stops |
| `toolDocs` | `"inline"` | `"on_demand"` lists tools by summary and leaves the rest to the `Help` tool |
| `evalGuard` | none | refuses a snippet before it runs |
| `sandbox` | QuickJS | runs the agent's code |

An agent definition also takes `systemPrompt` and `outputSchema`, a JSON Schema that makes its result an object instead of text.

`configure` also takes the app's default `store`, `rateLimit` and `logger`. `maxConcurrentEvaluations` caps evaluations running at once in the process (default: one per CPU), and `maxEvaluationsPerPrincipal` caps them per MCP caller (default: half of that, at least 1). Size the first to the process's memory: an evaluation can hold `sandboxMaxMemory` in its guest and twice that in its worker thread.

## Development

```sh
pnpm install
pnpm test        # offline; Postgres tests skip without a local Postgres
pnpm test:dist   # builds, then checks the package from dist/
pnpm test:live   # calls a real model; needs OPENAI_API_KEY
pnpm typecheck && pnpm lint
```

## Authors

Legion for TypeScript is created by Software Mansion, and is a port of [Legion for Elixir](https://github.com/software-mansion/legion).

Since 2012 [Software Mansion](https://swmansion.com) is a software agency with experience in building web and mobile apps as well as complex multimedia solutions. We are Core React Native Contributors, Elixir ecosystem experts, and live streaming and broadcasting technologies specialists. We can help you build your next dream product - [Hire us](https://swmansion.com/contact/projects).

Copyright 2026, [Software Mansion](https://swmansion.com)

## License

MIT License - see [LICENSE](LICENSE) for details.
