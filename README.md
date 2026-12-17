# Legion for TypeScript

[![Legion for Elixir](https://img.shields.io/badge/Elixir-6E7781?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjIyLjIgMCA4My41OSAxMjgiPjxwYXRoIGZpbGw9IiM4ODQ3YjkiIGQ9Ik04Ny44IDU4LjFjLTMtMi44LTYuNC01LjctMTAuNC04LjUtOS42LTYuOS0xNC4zLTE1LjItMTYuNi0yMi43IDAgMC0yLjcgNC41LTUuMSA5LjItMy45IDcuNi03LjYgMjAuMS02LjggMzAuMiAxLjIgMyAyLjYgNS4xIDQuMyA4LjMgMi40IDQuNiA1LjIgOC42IDguMSAxMnExLjQuMiAyLjguM2MxMi4xLjkgMjMuMi0zLjggMjctMTIuMyAzLjEtNy0zLjItMTYuNS0zLjItMTYuNSIvPjxwYXRoIGZpbGw9IiNiODhjZDkiIGQ9Ik0xMDUuNyA4NC42QzEwNCA0Ni4zIDY3LjcgNTIuNyA2Ny43IDBhNzkgNzkgMCAwIDAtOC4xIDUuOHMtMi4zIDkuNiAxLjIgMjEuMWMyLjMgNy41IDcuMSAxNS44IDE2LjYgMjIuNyA0IDIuOSA3LjQgNS43IDEwLjQgOC41IDE1IDE0LjIgMTggMjYuNSAxOCAyNi41Ii8%2BPHBhdGggZmlsbD0iIzZlMmU5ZSIgZD0iTTU5LjYgNS44cy05LjQgOC45LTE2LjQgMjUuNWE5MSA5MSAwIDAgMC0xLjkgNC44czEuMSAxNC4zIDcuNiAzMC4yYy0uOC0xMC4yIDIuOS0yMi43IDYuOC0zMC4yIDIuNC00LjcgNS4xLTkuMiA1LjEtOS4yLTMuNS0xMS41LTEuMi0yMS4xLTEuMi0yMS4xIi8%2BPHBhdGggZmlsbD0iI2I4OGNkOSIgZD0iTTU5LjYgNS44Yy0xMSA4LjktMTkuMSAyMC4zLTI0LjggMzEuOCAwIDAtMi4yIDEwLjkuOSAyNS42IDAgMCAuMy0xMi40IDUuNi0yNy4xYTkxIDkxIDAgMCAxIDEuOS00LjhjNy4xLTE2LjYgMTYuNC0yNS41IDE2LjQtMjUuNSIvPjxwYXRoIGZpbGw9IiM4ODQ3YjkiIGQ9Ik0zNC44IDM3LjZDMjUuNiA1NS44IDIyLjIgNzQuNCAyMi4yIDg0LjZjMCAwIDcuNyAxMi45IDI3LjkgMTcuMmE2MyA2MyAwIDAgMCA4IDEuMiA2OSA2OSAwIDAgMS0yLjYtMi43Yy0yLjQtMi41LTQuNS01LjMtNi41LTguMS01LjYtOC05LjMtMTYuMS0xMC40LTE4LjZhNyA3IDAgMCAxLS4zLS44Yy0xLjMtMy42LTItNi40LTIuNy05LjgtMy4xLTE0LjYtLjktMjUuNi0uOS0yNS42Ii8%2BPHBhdGggZmlsbD0iIzZlMmU5ZSIgZD0iTTc5LjcgMTAxLjRjMTguOS00LjcgMjYtMTYuOCAyNi0xNi44cy0zLTEyLjMtMTgtMjYuNWMwIDAgNi4zIDkuNSAzLjIgMTYuNS0zLjggOC42LTE0LjkgMTMuMi0yNyAxMi4zYTQyIDQyIDAgMCAxLTIuOC0uM2M1LjkgNi45IDEyLjQgMTEuNSAxOC41IDE0LjciLz48cGF0aCBmaWxsPSIjYjg4Y2Q5IiBkPSJNMTA1LjggODYuM2E2MyA2MyAwIDAgMC0uMS0xLjdzLTcuMiAxMi4xLTI2IDE2LjhjMTAuOSA1LjcgMjAgNi42IDIwIDYuNmE0MS41IDQxLjUgMCAwIDAgNi4xLTIxLjciLz48cGF0aCBmaWxsPSIjODg0N2I5IiBkPSJNNzkuNyAxMDEuNGMtNC41IDEuMS05LjcgMS44LTE1LjcgMS44YTcyIDcyIDAgMCAxLTUuOC0uMmMxNS41IDE0LjggMzEuNiAxNi4xIDMxLjYgMTYuMWE0MiA0MiAwIDAgMCA5LjktMTEuMXMtOS4xLS45LTIwLTYuNiIvPjxwYXRoIGZpbGw9IiNiODhjZDkiIGQ9Ik01OC4yIDEwM2E2MyA2MyAwIDAgMS04LTEuMmMuMiAxLjYuNSAzLjEuOCA0LjUgMyAxNC43IDEzLjEgMjEuNyAxMy4xIDIxLjdhNDEuNiA0MS42IDAgMCAwIDI1LjgtOC45cy0xNi4xLTEuMy0zMS42LTE2LjEiLz48cGF0aCBmaWxsPSIjYTA2NmNjIiBkPSJNMjIuMiA4Ni4zYzAgMjMgMTguNyA0MS43IDQxLjggNDEuNyAwIDAtMTAuMS03LTEzLjEtMjEuN2E4OSA4OSAwIDAgMS0uOC00LjVjLTIwLjMtNC4zLTI3LjktMTcuMi0yNy45LTE3LjJhNDIgNDIgMCAwIDAgMCAxLjciLz48cGF0aCBmaWxsPSIjNTMxZjdhIiBkPSJNNjQgMTAzLjJjNS45IDAgMTEuMi0uNyAxNS43LTEuOC02LTMuMi0xMi42LTcuOC0xOC41LTE0LjctMi45LTMuNC01LjctNy40LTguMS0xMi0xLjYtMy4yLTMuMS01LjMtNC4zLTguMy02LjUtMTYtNy42LTMwLjItNy42LTMwLjItNS4zIDE0LjctNS42IDI3LjEtNS42IDI3LjEuNyAzLjMgMS4zIDYuMSAyLjcgOS44IDAgMCAuMS4zLjMuOCAxLjEgMi41IDQuOCAxMC42IDEwLjQgMTguNiAxLjkgMi44IDQuMSA1LjYgNi41IDguMWE2OSA2OSAwIDAgMCAyLjYgMi43cS40IDAgLjguMSAyLjQuMiA1IC4yIi8%2BPC9zdmc%2B)](https://github.com/software-mansion/legion)
[![Legion for Python](https://img.shields.io/badge/Python-6E7781?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjEyLjgxIDEyLjI1IDEwMi4zOCAxMDMuNTEiPjxsaW5lYXJHcmFkaWVudCBpZD0icHl0aG9uLW9yaWdpbmFsLWEiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIiB4MT0iNzAuMjUyIiB5MT0iMTIzNy40NzYiIHgyPSIxNzAuNjU5IiB5Mj0iMTE1MS4wODkiIGdyYWRpZW50VHJhbnNmb3JtPSJtYXRyaXgoLjU2MyAwIDAgLS41NjggLTI5LjIxNSA3MDcuODE3KSI%2BPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjNUE5RkQ0Ii8%2BPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjMzA2OTk4Ii8%2BPC9saW5lYXJHcmFkaWVudD48bGluZWFyR3JhZGllbnQgaWQ9InB5dGhvbi1vcmlnaW5hbC1iIiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgeDE9IjIwOS40NzQiIHkxPSIxMDk4LjgxMSIgeDI9IjE3My42MiIgeTI9IjExNDkuNTM3IiBncmFkaWVudFRyYW5zZm9ybT0ibWF0cml4KC41NjMgMCAwIC0uNTY4IC0yOS4yMTUgNzA3LjgxNykiPjxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iI0ZGRDQzQiIvPjxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI0ZGRTg3MyIvPjwvbGluZWFyR3JhZGllbnQ%2BPHBhdGggZmlsbD0idXJsKCNweXRob24tb3JpZ2luYWwtYSkiIGQ9Ik02My40IDJjLTQuMiAwLTguMy40LTExLjggMS0xMC40IDEuOC0xMi4zIDUuNy0xMi4zIDEyLjh2OS40aDI0Ljd2My4xSDMwYy03LjIgMC0xMy41IDQuMy0xNS40IDEyLjUtMi4zIDkuNC0yLjQgMTUuMyAwIDI1LjEgMS44IDcuMyA1LjkgMTIuNSAxMy4xIDEyLjVoOC41VjY3LjJjMC04LjIgNy4xLTE1LjMgMTUuNC0xNS4zaDI0LjdjNi45IDAgMTIuMy01LjcgMTIuMy0xMi41VjE1LjhjMC02LjctNS42LTExLjctMTIuMy0xMi44LTQuMi0uNy04LjYtMS0xMi45LTF6TTUwIDkuNmMyLjUgMCA0LjYgMi4xIDQuNiA0LjcgMCAyLjYtMi4xIDQuNy00LjYgNC43LTIuNiAwLTQuNi0yLjEtNC42LTQuNyAwLTIuNiAyLjEtNC43IDQuNi00Ljd6IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwIDEwLjI2KSIvPjxwYXRoIGZpbGw9InVybCgjcHl0aG9uLW9yaWdpbmFsLWIpIiBkPSJNOTEuNyAyOC40djExYzAgOC41LTcuMiAxNS43LTE1LjQgMTUuN0g1MS42Yy02LjggMC0xMi4zIDUuOC0xMi4zIDEyLjV2MjMuNWMwIDYuNyA1LjggMTAuNiAxMi4zIDEyLjUgNy44IDIuMyAxNS4zIDIuNyAyNC43IDAgNi4yLTEuOCAxMi4zLTUuNCAxMi4zLTEyLjV2LTkuNEg2My45di0zLjFoMzdjNy4yIDAgOS45LTUgMTIuMy0xMi41IDIuNi03LjcgMi41LTE1LjIgMC0yNS4xLTEuOC03LjEtNS4yLTEyLjUtMTIuMy0xMi41aC05LjN6TTc3LjggODcuOWMyLjYgMCA0LjYgMi4xIDQuNiA0LjcgMCAyLjYtMi4xIDQuNy00LjYgNC43LTIuNSAwLTQuNi0yLjEtNC42LTQuNyAwLTIuNiAyLjEtNC43IDQuNi00Ljd6IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwIDEwLjI2KSIvPjwvc3ZnPg%3D%3D)](https://github.com/software-mansion-labs/legion-python)
[![Legion for TypeScript](https://img.shields.io/badge/TypeScript-235A97?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjEuNSAxLjQxIDEyNSAxMjUiPjxwYXRoIGZpbGw9IiNmZmYiIGQ9Ik0yMi43IDQ3aDk5Ljd2NzMuN0gyMi43eiIvPjxwYXRoIGRhdGEtbmFtZT0ib3JpZ2luYWwiIGZpbGw9IiMzMTc4QzYiIGQ9Ik0xLjUgNjMuOXY2Mi41aDEyNXYtMTI1SDEuNXptMTAwLjctNWExNS42IDE1LjYgMCAwIDEgNy44IDQuNSAyMC42IDIwLjYgMCAwIDEgMyA0YzAgLjItNS40IDMuOC04LjcgNS44LS4xLjEtLjYtLjQtMS4xLTEuMmE3LjEgNy4xIDAgMCAwLTUuOS0zLjVjLTMuOC0uMy02LjIgMS43LTYuMiA1YTQuNiA0LjYgMCAwIDAgLjUgMi4zYy44IDEuNyAyLjQgMi44IDcuMiA0LjkgOC45IDMuOSAxMi44IDYuNCAxNS4yIDEwIDIuNyA0IDMuMiAxMC41IDEuNCAxNS4yLTIgNS4yLTYuOSA4LjctMTMuOCA5LjlhMzguMyAzOC4zIDAgMCAxLTkuNS0uMSAyMyAyMyAwIDAgMS0xMi43LTYuNmMtMS4xLTEuMy0zLjQtNC42LTMuMi00LjhhOS4zIDkuMyAwIDAgMSAxLjEtLjdMODIgMTAxbDMuNi0yLjEuOCAxLjFhMTYuOCAxNi44IDAgMCAwIDQuNyA0LjVjNCAyLjEgOS41IDEuOCAxMi4yLS42YTUuNCA1LjQgMCAwIDAgLjctNi45Yy0xLTEuNC0zLTIuNi04LjYtNS02LjUtMi44LTkuMi00LjUtMTEuOC03LjJhMTYuNSAxNi41IDAgMCAxLTMuNC02LjIgMjUgMjUgMCAwIDEtLjItOGMxLjMtNi4yIDYtMTAuNiAxMi44LTExLjlhMzEuNyAzMS43IDAgMCAxIDkuNS4zem0tMjkuMyA1LjJ2NS4xSDU2Ljd2NDYuMkg0NS4xVjY5LjNIMjguOXYtNWE0OS4yIDQ5LjIgMCAwIDEgLjEtNS4yQzI5LjEgNTkgMzkgNTkgNTEgNTloMjEuOHoiLz48L3N2Zz4%3D)](https://github.com/software-mansion-labs/legion-typescript)

[![CI](https://github.com/software-mansion-labs/legion-typescript/actions/workflows/ci.yml/badge.svg)](https://github.com/software-mansion-labs/legion-typescript/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/@swmansion/legion.svg)](https://github.com/software-mansion-labs/legion-typescript/blob/main/LICENSE)
[![Version](https://img.shields.io/npm/v/@swmansion/legion.svg)](https://www.npmjs.com/package/@swmansion/legion)

Legion is a TypeScript runtime for AI agents that live inside your Node.js application and get things done by writing code.

You give an agent some of your functions as tools. When it gets a task, the agent reads the tools' source, writes a JavaScript snippet, runs it in a sandbox, looks at the result and keeps going until the task is done. One step can loop and branch over your data instead of making an LLM round trip per tool call. [Anthropic on why code execution beats tool calling](https://www.anthropic.com/engineering/code-execution-with-mcp).

You can run an agent two ways:

- **In your app.** Your code hands the agent a task, and Legion calls the LLM, runs the code it writes and gives you the answer.
- **Over MCP.** Claude Code, Cursor or another MCP client connects to your app. Its model writes the code and Legion runs it in the agent's sandbox, so your app needs no API key.

Both share your tools, the sandbox, persistence and rate limits.

Legion isn't a coding agent - it won't edit your codebase. Use Claude Code or Codex for that.

Not on TypeScript? There's also the original [Legion for Elixir](https://github.com/software-mansion/legion) and [Legion for Python](https://github.com/software-mansion-labs/legion-python).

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
