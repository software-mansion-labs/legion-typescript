// Checks @swmansion/evoca installed from its packed tarball: the core loads
// and the sandbox calls a tool. Without --peers it also checks that the
// optional peers are absent, so the core is known to load without them; with
// --peers, the entry points that need them load too.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { defineTool, javascriptSandbox } from "@swmansion/evoca";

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
});
assert.equal(outcome.ok, true, outcome.error);
assert.equal(outcome.value, 42);

if (withPeers) {
  assert.equal(typeof (await import("@swmansion/evoca/mcp")).createMcpServer, "function");
  assert.equal(typeof (await import("@swmansion/evoca/postgres")).PostgresStore, "function");
} else {
  for (const peer of ["pg", "@modelcontextprotocol/sdk"]) {
    const manifest = new URL(`node_modules/${peer}/package.json`, import.meta.url);
    assert.equal(existsSync(manifest), false, `${peer} is installed`);
  }
}

const { version } = require("@swmansion/evoca/package.json");
console.log(`@swmansion/evoca ${version}: checked ${withPeers ? "with" : "without"} its optional peers`);
