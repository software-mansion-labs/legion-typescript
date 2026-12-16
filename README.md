# Legion for TypeScript

Legion is a TypeScript runtime for AI agents that live inside your Node.js application and get things done by writing code.

You give an agent some of your functions as tools. When it gets a task, the agent reads the tools' source, writes a JavaScript snippet, runs it in a sandbox, looks at the result and keeps going until the task is done. One step can loop and branch over your data instead of making an LLM round trip per tool call. [Anthropic on why code execution beats tool calling](https://www.anthropic.com/engineering/code-execution-with-mcp).

You can run an agent two ways:

- **In your app.** Your code hands the agent a task, and Legion calls the LLM, runs the code it writes and gives you the answer.
- **Over MCP.** Claude Code, Cursor or another MCP client connects to your app. Its model writes the code and Legion runs it in the agent's sandbox, so your app needs no API key.

Both share your tools, the sandbox, persistence and rate limits.

Legion isn't a coding agent - it won't edit your codebase. Use Claude Code or Codex for that.

This package is the TypeScript port of [Legion for Elixir](https://github.com/software-mansion/legion).

## Installation

```sh
npm install @swmansion/legion
```

Legion needs Node.js 22 or newer. Bun, Deno, browsers and edge runtimes are not supported. The default model is `openai:gpt-5.6-luna`, which reads `OPENAI_API_KEY` from the environment.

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

A turn ends in `{ status: "ok", result }`, or in `{ status: "cancel", reason }` when a limit stopped it - too many iterations, too many failures in a row, or a rate limit. A failed model request counts as one of those failures, even when the provider refuses the key. A setup no request can fix rejects with its error instead: a `provider:model` string Legion can't resolve fails the start, and a missing API key or provider setting, or a provider package built for another AI SDK version, fails the call.

### Over MCP

Serve the same agent to MCP clients. MCP support needs the optional `@modelcontextprotocol/sdk` package next to Legion:

```ts
import { createMcpServer } from "@swmansion/legion/mcp";

const mcp = createMcpServer({ agent: SupportAgent, name: "my_app", version: "1.0.0" });

await mcp.listen(4000);
// or, in an app that has an HTTP server: app.all("/mcp", (request, response) => mcp.handleRequest(request, response, request.body));
```

Add `http://localhost:4000/mcp` to your client as an HTTP server. Its model gets two tools: `help` to read your tools' source, and `repl` to run JavaScript in the agent's sandbox.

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

Key `agentId` on the user, not on `call.auth.clientId`: that's the MCP client app, which all its users share. Calls under one `agentId` run in one agent and share its variables, so refuse a call that names no user rather than let it share an agent with every other such call.

Without `session`, every MCP session gets an anonymous agent of its own that stops with the session. For a stdio server, pass the SDK's `StdioServerTransport` to `mcp.connect()`.

A session answers only the caller that opened it, told apart by token unless you pass `principal`. A session keyed on the token can no longer be reached once the token is refreshed, so an anonymous agent's variables are lost, and it still counts toward `maxSessions` until it idles out. The server keeps at most `maxSessions` (100) sessions open, and `maxSessionsPerPrincipal` (20) per caller. An MCP agent keeps the last 40 messages of its conversation, since the client's model keeps its own, and 1 MB of variables unless its `maxBindingsBytes` says otherwise.

## Features

- **Tools.** `defineTool` turns functions into a tool. The agent reads the file that defines it - TypeScript, types and doc comments included - so there's no schema to keep in sync. After a build it reads the same file through its source map, or the compiled functions and their doc comments when there is none. The model sees the whole file, so give a tool a file of its own and keep it a small facade that returns plain data; pass `description` to hand it something else to read.
- **Sandbox.** Agents write JavaScript that runs in [QuickJS](https://github.com/quickjs-ng/quickjs) compiled to WebAssembly, each evaluation in a fresh VM on its own worker thread with limits on time, memory and tool calls. The guest has the JavaScript language and nothing else - no `process`, modules, network or timers - and your tools are the only way out. Tool functions are awaited from the code, several at once with `Promise.all`, up to 32 at a time. Another language can be plugged in through the `Sandbox` interface.
- **Authorization.** Tools read the current user from `Vault` and authorize each call themselves, as a route handler would. `Vault` lives in the async context, so it follows a request into its agents, their sub-agents and parallel runs. Generated code can't read or change it, so it can't act as someone else or get at credentials kept there. It still picks the arguments, so check them: `track(orderId)` above passes the user along so `trackOrder` can refuse someone else's order.
- **Long-lived agents.** `start(agent)` starts an agent that keeps its conversation across `agent.call(message)`. `agent.eval(code)` runs code in its sandbox without a model. Stop one with `agent.stop()`, or tie it to a lifetime with an `AbortSignal`. A turn that ends without an answer (its call given up on, the agent killed) keeps the steps it finished and a note that the request was dropped, so the next turn's model doesn't carry it out. If the store can't save the end of a turn, the row keeps what the store last had, and recovery can run the turn again, as after a crash. Each call's tools read the `Vault` of whoever made it. A `vault` passed to `start` or `resume` stays with the agent and wins over the caller's `Vault.run` values, so pass per-request values, like the signed-in user, with each call: `agent.call(message, { vault })`.
- **Sub-agents.** With `agentTool({ agents })`, an agent's code hands subtasks to other agents, one at a time or in parallel. To split the work in your own code rather than leave it to the LLM, `parallel` runs several agents at once and `pipeline` feeds each agent's answer to the next. `humanTool({ handler })` lets an agent ask a person mid-task.
- **Persistence.** Pass a `store` and an `agentId` and the conversation is saved and continued on the next start. `resume(agentId)` brings an agent back after a crash or deploy and finishes the turn it was in; `recoverInterrupted` does it for every interrupted run at boot. `MemoryStore` ships in the core and keeps the 10,000 conversations saved last (`maxConversations`), plus any a `MemoryRateLimiter` rule still counts, so starting conversations can't reset a limit. `PostgresStore` comes from `@swmansion/legion/postgres` and takes a [`pg`](https://node-postgres.com) pool of at least two connections; run `migrate(pool)` first to create its table. Vault values, like the signed-in user, are not saved, so give `recoverInterrupted` a `startOptions` function that returns each recovered agent's `vault`.
- **Several processes.** An agent lives in one process's memory, so with several processes on one store, serve each conversation from one process at a time. `PostgresStore` claims an agent's id for every model turn, so a turn that would overlap another process's fails with `ClaimedElsewhereError` instead of running twice. `eval` steps, which MCP's `repl` runs, take no claim, so route each MCP conversation to one process too. With `PostgresStore`, `recoverInterrupted` skips every turn a live process is running, so it's safe at every instance's boot, rolling deploys included. A turn whose process dies after boot recovery ran stays `running` until `recoverInterrupted` runs again or its id is started again, which closes it, so run `recoverInterrupted` on a timer too. A start under an id that a recovery in this process is finishing waits for that turn; aborting the start's `signal` gives up the wait. One that another process is recovering fails with `ClaimedElsewhereError`. Claims are session-level advisory locks, so they don't work through pgbouncer in transaction mode.
- **Rate limiting.** Each user, IP or tenant gets caps on agents, tokens and code evaluations per time window, and on concurrent turns. A turn is checked before it runs, so a denied one never reaches the LLM. `MemoryRateLimiter` and `PostgresRateLimiter` implement the `RateLimiter` interface. The cap on concurrent turns counts the agents running in this process, unless `PostgresRateLimiter` gets an `isRunning` that knows about the others.
- **Eval guard.** An `evalGuard` sees every snippet before it runs and can refuse it, for policy the sandbox cannot express. `llmGuard({ policy })` writes one from a policy in plain language.
- **Structured output and images.** Give an agent an `outputSchema` (JSON Schema) and its result is that object. Without one the result is text, and a value the agent's code returned is written as JSON. Send images and files with `image()`, `imageUrl()` and `file()`.
- **Observability.** `Telemetry.attach` receives an event for every turn, model request, evaluation and MCP call, and `Telemetry.attachDefaultLogger()` logs them in a readable form.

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

`model` is a `provider:model` string, resolved through the [AI SDK](https://ai-sdk.dev) provider package of that name: `@ai-sdk/openai` comes with Legion, and `anthropic:...` or `google:...` work once the application installs `@ai-sdk/anthropic` or `@ai-sdk/google`, Legion's optional peers. Any other `@ai-sdk/<name>` package works if Legion can import it. If it can't, as under pnpm with `hoist=false`, or the provider has another name, register it with `registerProvider(name, provider)`. It can also be an AI SDK model object, for [local models](https://ai-sdk.dev/providers/openai-compatible-providers) and custom settings, or a function that answers the request itself, which is how tests script an agent.

| Setting | Default | |
| --- | --- | --- |
| `model` | `"openai:gpt-5.6-luna"` | |
| `maxIterations` | `10` | successful execution steps per turn |
| `maxRetries` | `3` | consecutive failures before a turn gives up |
| `sandboxTimeout` | `60_000` | milliseconds per evaluation, tool calls included |
| `sandboxMaxMemory` | `256_000_000` | bytes per evaluation |
| `maxToolCalls` | `1_000` | tool calls per evaluation; later ones fail in the code without reaching your tools |
| `thinkingTimeout` | `300_000` | milliseconds per model request |
| `bindingScope` | `"turn"` | how long the code's variables live: `"iteration"`, `"turn"` or `"conversation"` |
| `maxMessageLength` | `40_000` | bytes of one message; longer text is truncated |
| `maxBindingsBytes` | `10_000_000` | bytes of variables kept between evaluations |
| `idleTimeout` | `Infinity` | milliseconds without a call before a started agent stops |
| `maxSubAgents` | `10` | sub-agents one agent runs at once, long-lived ones and one-shot tasks alike |
| `subAgentIdleTimeout` | `1_800_000` | milliseconds before an unused sub-agent stops |
| `toolDocs` | `"inline"` | `"on_demand"` lists tools by summary and leaves the rest to the `Help` tool |
| `evalGuard`, `sandbox` | none, QuickJS | |

An agent definition also takes `systemPrompt`, `outputSchema` and `actionTypes`.

`configure` also takes what belongs to the whole application: the default `store`, `trackUsage`, the `rateLimit` limiter and default policy, and a `logger`. `maxConcurrentEvaluations` sets how many evaluations the process runs at once (default: one per CPU). `maxEvaluationsPerPrincipal` sets how many of them one MCP caller, the server's `principal`, runs at once (default: half, at least 1), so one caller can't make everyone else's evaluations time out. Calls without a principal, as without authentication, have no cap of their own.

Size `maxConcurrentEvaluations` to the memory the process has. An evaluation can hold `sandboxMaxMemory` in its guest and twice that in its worker thread. Its slot also carries the evaluations its sub-agents run meanwhile and stays taken until the last of them ends and their tool calls return: up to 1 + `maxSubAgents` + `maxSubAgents`² sandboxes when sub-agents delegate once more, and another power of `maxSubAgents` for each level below that. A tool call still running when its evaluation times out holds the slot until it returns, and counts against `maxEvaluationsPerPrincipal` too. Evaluations waiting for a slot meanwhile can time out without running. Pass `Vault.signal()` on to whatever a tool awaits, so its calls stop when the evaluation does.

## Development

```sh
pnpm install
pnpm test        # offline suite; the Postgres tests need a local Postgres and are skipped without one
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
