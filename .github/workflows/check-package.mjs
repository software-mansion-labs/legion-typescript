// Checks @swmansion/legion installed from its packed tarball: the core and the
// Postgres entry point load, and the sandbox calls a tool. Without --peers it
// also checks that the optional peers are absent, so they are known to load
// without them; with --peers, the MCP entry point loads too, and agents on
// Anthropic and Google models start. Nothing here asks a model.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { defineAgent, defineTool, javascriptSandbox, start } from "@swmansion/legion";

const require = createRequire(import.meta.url);
const withPeers = process.argv.includes("--peers");

const Numbers = defineTool({
  name: "Numbers",
  functions: {
    /** Twice the number */
    double: (number) => number * 2,
  },
});

const outcome = await javascriptSandbox.execute({
  code: "return await Numbers.double(21)",
  tools: [Numbers],
  references: [],
  bindings: undefined,
  timeout: 5_000,
  maxMemory: 32_000_000,
  maxToolCalls: 1_000,
});
assert.equal(outcome.ok, true, outcome.error);
assert.equal(outcome.value, 42);

// PostgresStore takes the application's pool, so it needs no pg of its own.
assert.equal(typeof (await import("@swmansion/legion/postgres")).PostgresStore, "function");

const startOn = (model) =>
  start(defineAgent({ name: `${model.split(":")[0]}Agent`, description: "Checks its model.", model }));

if (withPeers) {
  assert.equal(typeof (await import("@swmansion/legion/mcp")).createMcpServer, "function");
  for (const model of ["anthropic:claude-x", "google:gemini-x"]) await (await startOn(model)).stop();
} else {
  for (const absent of ["pg", "@modelcontextprotocol/sdk", "@ai-sdk/anthropic", "@ai-sdk/google"]) {
    const manifest = new URL(`node_modules/${absent}/package.json`, import.meta.url);
    assert.equal(existsSync(manifest), false, `${absent} is installed`);
  }
  await assert.rejects(startOn("anthropic:claude-x"), /install @ai-sdk\/anthropic/);
}

const { version } = require("@swmansion/legion/package.json");
console.log(`@swmansion/legion ${version}: checked ${withPeers ? "with" : "without"} its optional peers`);
