// Checks the built package the way an application uses it: a tool defined in
// the application's own files, compiled or bundled by the application's own
// build, importing "@swmansion/legion" from dist/. Run with `pnpm test:dist`.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const work = join(here, ".work");
const binary = (name) => join(root, "node_modules", ".bin", name);
const environment = { ...process.env, OPENAI_API_KEY: "", NODE_NO_WARNINGS: "1" };

async function compile(name, flags) {
  const outputDirectory = join(work, name);
  await run(
    binary("tsc"),
    [
      join(work, "source", "orders-tool.ts"),
      join(work, "source", "run.ts"),
      "--outDir",
      outputDirectory,
      "--rootDir",
      join(work, "source"),
      "--module",
      "nodenext",
      "--target",
      "es2023",
      "--skipLibCheck",
      "--types",
      "node",
      "--ignoreConfig",
      ...flags,
    ],
    { cwd: root },
  );
  return outputDirectory;
}

async function output(command, parameters) {
  const { stdout } = await run(command, parameters, { cwd: root, env: environment });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

function assertAgentRan(printed) {
  assert.deepEqual(printed.result, { status: "ok", result: "It shipped on Monday." });
  assert.equal(printed.told[0], "Where's my hoodie?");
  assert.equal(
    printed.told[1],
    'Code executed successfully. Result:\n```\n"order 3 shipped on Monday"\n```\n\nAvailable variables: `tracking`',
  );
}

before(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, "source"), { recursive: true });
  await cp(join(here, "fixture"), join(work, "source"), { recursive: true });
});

after(() => rm(work, { recursive: true, force: true }));

describe("a tool compiled by tsc", () => {
  test("with a source map next to its TypeScript: the model reads the original TypeScript", async () => {
    const outputDirectory = await compile("with-map", ["--sourceMap"]);
    const printed = await output(process.execPath, [join(outputDirectory, "run.js")]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "ts");
    assert.equal(
      printed.description.text,
      (await readFile(join(work, "source", "orders-tool.ts"), "utf8")).trim(),
    );
    assert.match(printed.description.text, /track: async \(orderId: number\): Promise<string> =>/);
  });

  test("with the sources inlined in the map, and the original file gone: still the original TypeScript", async () => {
    const outputDirectory = await compile("inline-sources", [
      "--inlineSourceMap",
      "--inlineSources",
    ]);
    const moved = join(work, "moved");
    await cp(outputDirectory, moved, { recursive: true });
    const printed = await output(process.execPath, [join(moved, "run.js")]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "ts");
    assert.match(printed.description.text, /interface Order \{/);
    assert.match(
      printed.description.text,
      /\/\*\* The signed-in customer's orders, newest first\. \*\//,
    );
  });

  test("with no source map: the functions as compiled, with their doc comments", async () => {
    const outputDirectory = await compile("no-map", []);
    const printed = await output(process.execPath, [join(outputDirectory, "run.js")]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "js");
    assert.equal(
      printed.description.text,
      [
        "const OrdersTool = {",
        "  /** The signed-in customer's orders, newest first. */",
        "  myOrders() {",
        '      return ORDERS[Vault.fetch("currentUser")] ?? [];',
        "  },",
        "",
        "  /**",
        "   * Carrier tracking status of one of the customer's orders.",
        "   * Throws when the order is not theirs.",
        "   */",
        '  "track": async (orderId) => {',
        '      const order = ORDERS[Vault.fetch("currentUser")]?.find(({ id }) => id === orderId);',
        "      if (!order)",
        "          throw new Error(`no order ${orderId} for this customer`);",
        "      return `order ${orderId} shipped on Monday`;",
        "  },",
        "};",
      ].join("\n"),
    );
  });
});

describe("a tool bundled by esbuild", () => {
  async function bundle(name, flags) {
    const outfile = join(work, name, "app.mjs");
    await run(
      binary("esbuild"),
      [
        join(work, "source", "run.ts"),
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--external:@swmansion/legion",
        `--outfile=${outfile}`,
        ...flags,
      ],
      { cwd: root },
    );
    return outfile;
  }

  test("minified, with no source map: every function is still there to read, by name", async () => {
    const printed = await output(process.execPath, [await bundle("minified", ["--minify"])]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "js");
    assert.match(printed.description.text, /^const OrdersTool = \{\n {2}myOrders\(\)\{/);
    assert.match(printed.description.text, /\n {2}"track": async \w+=>\{/);
    assert.match(printed.description.text, /shipped on Monday/);
  });

  test("with a linked source map: the original TypeScript of the file that defines the tool, not of the entry", async () => {
    const printed = await output(process.execPath, [await bundle("mapped", ["--sourcemap"])]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "ts");
    assert.match(
      printed.description.text,
      /^import \{ defineTool, Vault \} from "@swmansion\/legion";/,
    );
    assert.match(printed.description.text, /export const OrdersTool = defineTool\(\{/);
    assert.doesNotMatch(printed.description.text, /SupportAgent/);
  });
});

describe("a tool run from its TypeScript source", () => {
  test("under Node's type stripping", async () => {
    const source = join(work, "stripped");
    await cp(join(work, "source"), source, { recursive: true });
    await writeFile(
      join(source, "run.ts"),
      (await readFile(join(source, "run.ts"), "utf8")).replace(
        "./orders-tool.js",
        "./orders-tool.ts",
      ),
    );
    const printed = await output(process.execPath, [
      "--experimental-strip-types",
      join(source, "run.ts"),
    ]);

    assertAgentRan(printed);
    assert.equal(printed.description.language, "ts");
    assert.match(printed.description.text, /myOrders\(\): Order\[\] \{/);
  });
});

describe("the sandbox from dist", () => {
  test("starts its worker and its WebAssembly guest with no bundler help, and enforces its limits", async () => {
    const { javascriptSandbox } = await import("@swmansion/legion");
    const base = {
      tools: [],
      references: [],
      bindings: undefined,
      timeout: 5_000,
      maxMemory: 32_000_000,
      maxToolCalls: 1_000,
    };

    assert.deepEqual(
      await javascriptSandbox.execute({
        ...base,
        code: "kept = [1, 2].map((number) => number * 2); return kept",
      }),
      {
        ok: true,
        value: [2, 4],
        bindings: { kept: [2, 4] },
      },
    );
    assert.match(
      (await javascriptSandbox.execute({ ...base, code: "while (true) {}", timeout: 300 })).error,
      /timed out after 300 ms/,
    );
    assert.match(
      (
        await javascriptSandbox.execute({
          ...base,
          code: "const list = []; while (true) list.push('x'.repeat(1000) + list.length)",
        })
      ).error,
      /exceeded the memory limit/,
    );
    assert.match(
      (await javascriptSandbox.execute({ ...base, code: "return typeof process + typeof require" }))
        .value,
      /^undefinedfunction$/,
    );
  });

  test("the package's entry points load", async () => {
    const core = await import("@swmansion/legion");
    assert.equal(typeof core.execute, "function");
    assert.equal("then" in core, false);

    assert.equal(typeof (await import("@swmansion/legion/mcp")).createMcpServer, "function");
    assert.equal(typeof (await import("@swmansion/legion/postgres")).PostgresStore, "function");
  });
});

describe("the typings", () => {
  test("show the constructors' parameters, so a class made without them does not type-check", async () => {
    const consumer = join(work, "typings", "consumer.ts");
    await mkdir(dirname(consumer), { recursive: true });
    await writeFile(
      consumer,
      [
        'import { Agent, Tool } from "@swmansion/legion";',
        'import { McpServer } from "@swmansion/legion/mcp";',
        "// @ts-expect-error",
        "new Agent();",
        "// @ts-expect-error",
        "new Tool();",
        "// @ts-expect-error",
        "new McpServer();",
      ].join("\n"),
    );
    await run(
      binary("tsc"),
      [
        consumer,
        "--noEmit",
        "--strict",
        "--module",
        "nodenext",
        "--target",
        "es2023",
        "--skipLibCheck",
        "--types",
        "node",
        "--ignoreConfig",
      ],
      { cwd: root },
    );
  });
});
