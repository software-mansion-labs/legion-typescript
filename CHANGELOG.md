# Changelog

## v0.1.0 - Unreleased

The first release: a TypeScript port of [Legion](https://github.com/software-mansion/legion), Software Mansion's agent framework for Elixir.

### Highlights

- **Agents that act by writing code** - `defineAgent` and `defineTool` turn your functions into tools an agent calls from the JavaScript it writes, and `execute`, `start` and `agent.call` run it in your app
  - The model reads a tool's own source file, so there is no schema to keep in sync
  - `outputSchema` for structured results, `image()`, `imageUrl()` and `file()` for multipart messages
  - Any [AI SDK](https://ai-sdk.dev) model: a `provider:model` string, a model object, or a function
  - A setup no request can fix rejects with its cause instead of being retried: a model string Evoca can't resolve fails the start, and a missing API key or provider setting, or a provider package for another AI SDK version, fails the call. A provider's answer, a refused key included, is a failed request and is asked again
  - `@ai-sdk/anthropic` and `@ai-sdk/google` are optional peers, so `anthropic:` and `google:` strings resolve under pnpm too, wherever the application starts
- **Sandbox** - code runs in QuickJS compiled to WebAssembly, each evaluation in a fresh VM on its own worker thread, with time and memory limits; tools are the only way out
  - `maxConcurrentEvaluations` caps the evaluations a process runs at once (default: one per CPU); a sub-agent's evaluation runs on the slot of the parent evaluation under way or queued ahead of it, so a parent waiting on a long-lived sub-agent does not deadlock, and one slot can carry up to 1 + `maxSubAgents` + `maxSubAgents`² sandboxes, staying taken until the last of them ends
  - `maxEvaluationsPerPrincipal` caps the ones an MCP caller runs at once (default: half of them, at least 1); calls without a principal have no cap of their own
  - An evaluation keeps at most 32 tool calls in flight, and one call's arguments may take 10,000,000 characters as JSON
- **MCP server** - `createMcpServer` from `@swmansion/evoca/mcp` serves an agent to Claude Code, Cursor and other MCP hosts as `repl` and `help` tools, over stdio or Streamable HTTP
  - `authenticate`, `allowedOrigins`, and a `session` callback choosing the agent, vault and rate limits per call
  - A session answers only the principal that opened it; `maxSessions` (100) and `maxSessionsPerPrincipal` (20) cap how many are open
  - Needs the optional `@modelcontextprotocol/sdk` peer
- **Vault** - per-request values tools read and generated code cannot; each call runs in its caller's async context
- **Sub-agents** - `agentTool({ agents })` lets an agent delegate one task at a time, in parallel, or to a long-lived sub-agent, all within `maxSubAgents`; `parallel` and `pipeline` do the same from your code, and `humanTool` asks a person mid-task
  - A long-lived sub-agent stops with the evaluation that started it when that evaluation fails, since its id went with the evaluation's variables, so it no longer holds a `maxSubAgents` slot until its idle timeout
- **Persistence and recovery** - `MemoryStore`, and `PostgresStore` with `migrate` from `@swmansion/evoca/postgres` on your `pg` pool; `resume`, `recover` and `recoverInterrupted` finish a turn a crash or deploy cut short
  - `MemoryStore` keeps its newest `maxConversations` (10,000), plus any a `MemoryRateLimiter` rule still counts, so starting conversations can't reset a limit
  - `PostgresStore` claims an agent's id across processes for every turn, with an advisory lock on one shared connection: recovery skips a turn a live process is running, so it is safe at every instance's boot, and a turn that would overlap another process's fails with `ClaimedElsewhereError`
  - A start under an id a recovery is finishing waits for that turn, then starts with its own options; its `signal` aborting gives up the wait
  - `recoverInterrupted`'s `startOptions` maps each saved row to its agent's vault and limits, and a row whose agent no module defines is logged as it is skipped
  - A turn that ends without an answer is closed in the conversation: the steps it finished stay, followed by a note telling the model the request was dropped, so the next turn doesn't carry it out and no later save makes it recoverable again
- **Rate limiting** - caps per user, IP or tenant on agents, tokens and evaluations per window, and on concurrent turns, with `MemoryRateLimiter` and `PostgresRateLimiter`
- **Eval guard** - an `evalGuard` vets every snippet before it runs; `llmGuard({ policy })` reviews it with a model
- **Telemetry** - `Telemetry.attach` receives an event for every turn, model request, evaluation and MCP call
