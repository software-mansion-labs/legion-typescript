# Changelog

## v0.1.0 - Unreleased

The first release: a TypeScript port of [Legion for Elixir](https://github.com/software-mansion/legion).

### Highlights

- **Agents that act by writing code** - `defineTool` turns your functions into tools an agent calls from the JavaScript it writes, `defineAgent` defines the agent, and `execute`, `start` and `agent.call` run it in your app
  - The model reads a tool's own source file, so there is no schema to keep in sync
  - `outputSchema` for structured results; without one the result is always text, a value the code returned written as JSON. `image()`, `imageUrl()` and `file()` for multipart messages
  - Any [AI SDK](https://ai-sdk.dev) model: a `provider:model` string, a model object, or a function
  - A setup no request can fix, such as a model string Legion can't resolve or a missing API key, rejects with its cause instead of being retried. A provider's answer, a refused key included, is a failed request and is asked again
  - `@ai-sdk/anthropic` and `@ai-sdk/google` are optional peers, so `anthropic:` and `google:` strings resolve under pnpm too
- **Sandbox** - code runs in QuickJS compiled to WebAssembly, each evaluation in a fresh VM on its own worker thread, with time, memory and tool-call limits; tools are the only way out
  - `maxConcurrentEvaluations` caps the evaluations a process runs at once (default: one per CPU). Sub-agents' evaluations run on their parent's slot, so a parent waiting on a long-lived sub-agent doesn't deadlock, and one slot can carry up to 1 + `maxSubAgents` + `maxSubAgents`² sandboxes when sub-agents delegate once more
  - `maxEvaluationsPerPrincipal` caps the ones an MCP caller runs at once (default: half of them, at least 1); calls without a principal have no cap of their own
  - An evaluation keeps at most 32 tool calls in flight, and one call's arguments may take 10,000,000 characters as JSON
  - `maxToolCalls` caps the tool calls of one evaluation (default 1,000). Later ones fail in the code without reaching your tools
  - A tool call keeps its evaluation's slot taken until it returns, even after the evaluation times out, so the next evaluation that needs a slot waits for it instead of adding more calls on the host. `sandbox.tool_calls_overdue` reports calls still running `sandboxTimeout` after their evaluation ended
- **MCP server** - `createMcpServer` from `@swmansion/legion/mcp` serves an agent to Claude Code, Cursor and other MCP hosts as `repl` and `help` tools, over stdio or Streamable HTTP
  - `authenticate`, `allowedOrigins`, and a `session` callback choosing the agent, vault and rate limits per call
  - A session answers only the principal that opened it; `maxSessions` (100) and `maxSessionsPerPrincipal` (20) cap how many are open
  - Needs the optional `@modelcontextprotocol/sdk` peer
- **Vault** - per-request values tools read and generated code cannot; each call runs in its caller's async context
- **Sub-agents** - `agentTool({ agents })` lets an agent delegate one task at a time, in parallel, or to a long-lived sub-agent, all within `maxSubAgents`; `parallel` and `pipeline` do the same from your code, and `humanTool` asks a person mid-task
  - A long-lived sub-agent stops when the evaluation that started it fails, since its id went with that evaluation's variables
- **Persistence and recovery** - `MemoryStore`, and `PostgresStore` with `migrate` from `@swmansion/legion/postgres` on your `pg` pool; `resume`, `recover` and `recoverInterrupted` finish a turn a crash or deploy cut short
  - `MemoryStore` keeps the `maxConversations` (10,000) saved most recently, plus any a `MemoryRateLimiter` rule still counts, so starting conversations can't reset a limit
  - `PostgresStore` claims an agent's id for every model turn with an advisory lock. A turn that would overlap another process's fails with `ClaimedElsewhereError`, and recovery skips turns a live process is running, so it's safe at every instance's boot
  - Starting an id that a recovery in this process is finishing waits for that turn first; aborting the start's `signal` gives up the wait
  - `recoverInterrupted`'s `startOptions` maps each saved row to its agent's vault and limits; a row whose agent no module defines is skipped and logged
  - A turn that ends without an answer keeps the steps it finished and a note telling the model the request was dropped, so the next turn's model doesn't carry it out and no later save makes it recoverable again
- **Rate limiting** - caps per user, IP or tenant on agents, tokens and evaluations per window, and on concurrent turns, with `MemoryRateLimiter` and `PostgresRateLimiter`
- **Eval guard** - an `evalGuard` vets every snippet before it runs; `llmGuard({ policy })` reviews it with a model
- **Telemetry** - `Telemetry.attach` receives an event for every turn, model request, evaluation and MCP call
