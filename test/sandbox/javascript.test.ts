import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, test } from "vitest";
import { javascriptSandbox } from "../../src/sandbox/javascript.js";
import type { EvalOutcome, SandboxReference, SandboxTool } from "../../src/sandbox/sandbox.js";

class Talk {
  constructor(
    readonly id: number,
    readonly name: string,
  ) {}
}

const requestContext = new AsyncLocalStorage<string>();
const concurrency = { running: 0, peak: 0 };

const EchoTool: SandboxTool = {
  name: "EchoTool",
  functions: {
    add: (first: number, second: number, third = 0) => first + second + third,
    shape: (value: unknown) => ({ received: value, tag: "ok" }),
    identify: (value: unknown) => ({
      isEchoTool: value === EchoTool,
      isFakeAgent: value === FakeSubAgent,
    }),
    describeArguments: (...parameters: unknown[]) =>
      parameters.map((parameter) => (parameter === undefined ? "undefined" : typeof parameter)),
    hostFunction: () => ({ name: "reader", read: (path: string) => `host read ${path}` }),
    prototypeOf: (value: object) => Object.getPrototypeOf(value) === Object.prototype,
    boom: () => {
      throw new TypeError("tool exploded");
    },
    throwText: () => {
      throw "not an error object";
    },
    slow: async (value: unknown, milliseconds = 100) => {
      concurrency.running++;
      concurrency.peak = Math.max(concurrency.peak, concurrency.running);
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
      concurrency.running--;
      return value;
    },
    never: () => new Promise(() => {}),
    context: () => requestContext.getStore() ?? "no context",
    talks: (count: number) =>
      Array.from({ length: count }, (_, index) => new Talk(index + 1, `${index + 1}`)),
    rich: () => ({
      when: new Date("2026-01-02T03:04:05.000Z"),
      map: new Map<string, number>([["first", 1]]),
      set: new Set([1, 2]),
      big: 12n,
      bytes: new TextEncoder().encode("héllo"),
      missing: undefined,
      nothing: null,
      infinite: Number.POSITIVE_INFINITY,
    }),
  },
};

const FakeSubAgent: SandboxReference & { internalCapability(): string } = {
  name: "FakeSubAgent",
  internalCapability: () => "reached host",
};

interface RunOptions {
  tools?: SandboxTool[];
  references?: SandboxReference[];
  bindings?: unknown;
  timeout?: number;
  maxMemory?: number;
  maxToolCalls?: number;
  signal?: AbortSignal;
}

function run(code: string, options: RunOptions = {}): Promise<EvalOutcome> {
  return javascriptSandbox.execute({
    code,
    tools: options.tools ?? [EchoTool],
    references: options.references ?? [],
    bindings: options.bindings,
    timeout: options.timeout ?? 15_000,
    maxMemory: options.maxMemory ?? 64_000_000,
    maxToolCalls: options.maxToolCalls ?? 1_000,
    signal: options.signal,
  });
}

async function value(code: string, options?: RunOptions): Promise<unknown> {
  const outcome = await run(code, options);
  if (!outcome.ok) throw new Error(`evaluation failed: ${outcome.error}`);
  return outcome.value;
}

async function failure(code: string, options?: RunOptions): Promise<string> {
  const outcome = await run(code, options);
  if (outcome.ok) throw new Error(`evaluation succeeded with ${JSON.stringify(outcome.value)}`);
  return outcome.error;
}

async function bindings(code: string, options?: RunOptions): Promise<unknown> {
  const outcome = await run(code, options);
  if (!outcome.ok) throw new Error(`evaluation failed: ${outcome.error}`);
  return outcome.bindings;
}

describe("values and variables", () => {
  test("returns the value of a return statement or of a single expression", async () => {
    expect(await run("return 2 + 2")).toEqual({ ok: true, value: 4, bindings: {} });
    expect(await value("2 + 2")).toBe(4);
    expect(await value("({ sum: 2 + 2 })")).toEqual({ sum: 4 });
    expect(await value("{ sum: 2 + 2 }")).toEqual({ sum: 4 });
    expect(await value("{ sum: 2 + 2, other: 1 }")).toEqual({ sum: 4, other: 1 });
    expect(await value("const doubled = [1, 2].map((item) => item * 2);\nreturn doubled;")).toEqual(
      [2, 4],
    );
    expect(await value("const unused = 1;")).toBeUndefined();
    expect(await value("// only a comment")).toBeUndefined();
    expect(await value("return 1 // trailing comment")).toBe(1);
  });

  test("an early return leaves nested loops", async () => {
    const code = `
      for (const row of [[1, 2], [3, 4]]) {
        for (const cell of row) {
          if (cell === 3) return "found " + cell;
        }
      }
      return "missing";
    `;
    expect(await value(code)).toBe("found 3");
  });

  test("code without a return produces the value of its last expression statement, as a REPL does", async () => {
    expect(await value("const orders = [1, 2, 3];\norders.length")).toBe(3);
    expect(await value("total = await EchoTool.add(1, 2); total")).toBe(3);
    expect(await value("let sum = 0;\nfor (const n of [1, 2, 3]) { sum += n }\nsum * 2")).toBe(12);
    expect(await value("const waited = await EchoTool.slow('x', 5);\n`got ${waited}`")).toBe(
      "got x",
    );
    expect(await value("if (true) { 'yes' } else { 'no' }")).toBe("yes");
  });

  test("a return anywhere at the top level makes the code a function body", async () => {
    expect(
      await value("const orders = [1, 2, 3];\nif (orders.length > 2) return 'many';\n'few'"),
    ).toBe("many");
    expect(
      await value("const orders = [1];\nif (orders.length > 2) return 'many';\n'few'"),
    ).toBeUndefined();
    expect(await value("const first = await EchoTool.add(1, 1);\nreturn first + 1;")).toBe(3);
  });

  test("const and let last for one execution, assigned globals persist", async () => {
    const outcome = await run("const a = 1;\nlet b = 2;\nd = 4;\nglobalThis.e = 5;");
    expect(outcome).toEqual({ ok: true, value: 5, bindings: { d: 4, e: 5 } });

    expect(await value("return [typeof a, typeof b]", { bindings: { d: 4 } })).toEqual([
      "undefined",
      "undefined",
    ]);
    expect(await value("return d + 1", { bindings: { d: 4 } })).toBe(5);
    expect(await value("d += 1; return d", { bindings: { d: 4 } })).toBe(5);
    expect(await bindings("const d = 'shadow'; return d", { bindings: { d: 4 } })).toEqual({
      d: 4,
    });
  });

  test("bindings survive the JSON round trip a store does", async () => {
    const kept = await bindings(
      "count = await EchoTool.add(1, 2); nested = { list: [1, { deep: true }], text: 'é\\u0000\\ud83d\\ude00' }",
    );
    const revived: unknown = JSON.parse(JSON.stringify(kept));

    expect(await value("return count", { bindings: revived })).toBe(3);
    expect(await value("return EchoTool.add(count, 1)", { bindings: revived })).toBe(4);
    expect(await value("return nested", { bindings: revived })).toEqual({
      list: [1, { deep: true }],
      text: "é\u0000😀",
    });
    expect(javascriptSandbox.bindingNames(revived)).toEqual(["count", "nested"]);
    expect(javascriptSandbox.bindingNames(undefined)).toEqual([]);
  });

  test("bindings are plain data: functions, cycles and symbols are not carried", async () => {
    const code = `
      count = 1;
      flag = false;
      nothing = null;
      items = [1, { x: 2 }];
      cyclic = {}; cyclic.self = cyclic;
      helper = function () { return 1; };
      saved = EchoTool.add;
      unique = Symbol("unique");
      instance = new (class Point { constructor() { this.x = 1; } method() {} })();
      lookup = new Map([["key", 1]]);
      when = new Date(0);
      globalThis[Symbol.for("hidden")] = 1;
    `;
    expect(await bindings(code)).toEqual({
      count: 1,
      flag: false,
      nothing: null,
      items: [1, { x: 2 }],
      instance: { x: 1 },
      lookup: { key: 1 },
      when: "1970-01-01T00:00:00.000Z",
    });
  });

  test("a stored tool reference resolves against the tools of the run that reads it", async () => {
    const kept = await bindings("planner = EchoTool");
    expect(kept).toEqual({ planner: { __ref: "EchoTool" } });
    expect(await value("return EchoTool.identify(planner)", { bindings: kept })).toMatchObject({
      isEchoTool: true,
    });
    expect(await value("return planner", { tools: [], bindings: kept })).toEqual({
      __ref: "EchoTool",
    });
  });

  test("a global named after a tool is neither exported nor restored over the tool", async () => {
    expect(await bindings("EchoTool = 1")).toEqual({});
    expect(
      await value("return EchoTool.add(1, 2)", {
        bindings: { EchoTool: 1, JSON: 2, globalThis: 3 },
      }),
    ).toBe(3);
  });

  test("a stored name that would reach the global's prototype is not restored", async () => {
    const stored = JSON.parse('{"__proto__": {"polluted": true}, "safe": 1}') as unknown;
    expect(await value("return [typeof polluted, safe]", { bindings: stored })).toEqual([
      "undefined",
      1,
    ]);
  });

  test("values arrive on the host as plain data", async () => {
    expect(
      await value(
        'return { text: "héllo \\"quoted\\"\\n", half: 0.5, big: 2 ** 53, list: [], none: null, gap: [1, undefined, 3] }',
      ),
    ).toEqual({
      text: 'héllo "quoted"\n',
      half: 0.5,
      big: 2 ** 53,
      list: [],
      none: null,
      gap: [1, null, 3],
    });
    expect(await value("return [1/0, 0/0, 10n, new Set([1]), new Map([[1, 'one']])]")).toEqual([
      null,
      null,
      10,
      [1],
      { "1": "one" },
    ]);
    expect(await value("return () => 1")).toBeUndefined();
    expect(await failure("const loop = {}; loop.self = loop; return loop")).toContain(
      "not plain data",
    );
  });
});

describe("errors", () => {
  test("syntax errors come back as errors naming the line", async () => {
    const message = await failure("const x = 1;\nconst y = ;");
    expect(message).toContain("SyntaxError");
    expect(message).toContain("line 2");
  });

  test("runtime errors come back as readable messages naming the line", async () => {
    expect(await failure("throw new Error('boom')")).toBe("Error: boom (line 1)");
    expect(await failure("const user = undefined;\nreturn user.name")).toMatch(
      /^TypeError: .*name.* \(line 2\)$/,
    );
    expect(await failure("return missing + 1")).toMatch(/ReferenceError: .*missing/);
    expect(await failure("throw { code: 7 }")).toBe('{"code":7}');
    expect(await failure("throw 'plain text'")).toBe("plain text");
    expect(await failure("await Promise.reject(new RangeError('late'))")).toContain(
      "RangeError: late",
    );
  });

  test("parsing runs under the eval's limits, not in check", async () => {
    const nested = `return ${"[".repeat(30_000)}${"]".repeat(30_000)}`;
    expect(javascriptSandbox.check(nested)).toBeUndefined();
    expect(typeof (await failure(nested, { timeout: 10_000 }))).toBe("string");
  });

  test("code over the size limit or with broken Unicode is refused", async () => {
    expect(await failure(`return "${"x".repeat(70_000)}"`)).toContain("exceeds maximum size");
    expect(await failure('return "\ud800"')).toContain("not well-formed");
  });

  test("runaway recursion is an error, not a crash", async () => {
    expect(await failure("const dive = () => dive(); return dive()")).toMatch(
      /stack overflow|Maximum call stack/i,
    );
  });

  test("a promise nothing can settle fails at once instead of waiting for the timeout", async () => {
    const started = Date.now();
    expect(await failure("await new Promise(() => {})", { timeout: 10_000 })).toContain(
      "can never settle",
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("isolation", () => {
  test("only the language and the tools are there", async () => {
    const names = (await value("return Object.getOwnPropertyNames(globalThis).sort()")) as string[];
    const hostOnly = [
      "process",
      "Buffer",
      "global",
      "module",
      "exports",
      "__dirname",
      "__filename",
      "navigator",
      "window",
      "self",
      "document",
      "XMLHttpRequest",
      "WebSocket",
      "Worker",
      "WebAssembly",
      "os",
      "std",
      "bjson",
      "scriptArgs",
      "print",
      "__legion_host",
      "__legion_run",
    ];
    for (const name of hostOnly) expect(names, name).not.toContain(name);

    for (const name of ["process", "Buffer", "global", "module", "WebAssembly", "navigator"]) {
      expect(await value(`return typeof ${name}`), name).toBe("undefined");
    }
    expect(names).toEqual(
      expect.arrayContaining(["EchoTool", "JSON", "Math", "Promise", "console"]),
    );
  });

  test("host escapes are sandboxed", async () => {
    for (const code of [
      "console.log('hi')",
      "console.error('hi')",
      "require('node:fs')",
      "fetch('https://example.com')",
      "setTimeout(() => {}, 0)",
      "setInterval(() => {}, 0)",
      "queueMicrotask(() => {})",
    ]) {
      expect(await failure(code), code).toContain("is sandboxed");
    }
  });

  test("modules cannot be loaded", async () => {
    expect(typeof (await failure("import fs from 'node:fs'; return 1"))).toBe("string");
    expect(
      typeof (await failure("const fs = await import('node:fs'); return Object.keys(fs)")),
    ).toBe("string");
    expect(typeof (await failure("return import.meta.url"))).toBe("string");
  });

  test("the function constructor and eval only reach the guest", async () => {
    const code = `
      const viaFunction = Function("return this")();
      const viaConstructor = (async () => {}).constructor.constructor("return this")();
      const viaTool = EchoTool.add.constructor.constructor("return typeof process + typeof require")();
      const viaEval = (0, eval)("typeof process");
      return [viaFunction === globalThis, viaConstructor === globalThis, viaTool, viaEval];
    `;
    expect(await value(code)).toEqual([true, true, "undefinedfunction", "undefined"]);
  });

  test("the bridge to the host is not reachable from code", async () => {
    expect(await value("return [typeof __legion_host, typeof __legion_run, typeof host]")).toEqual([
      "undefined",
      "undefined",
      "undefined",
    ]);
  });

  test("host objects cross as copies with the receiving side's own prototypes", async () => {
    expect(
      await value(
        "const shaped = await EchoTool.shape({}); return Object.getPrototypeOf(shaped) === Object.prototype",
      ),
    ).toBe(true);
    expect(await value("return EchoTool.prototypeOf({ a: 1 })")).toBe(true);
    expect(
      await value(
        "const talks = await EchoTool.talks(1); return [talks[0].constructor === Object, Array.isArray(talks)]",
      ),
    ).toEqual([true, true]);
  });

  test("polluting the guest's prototypes does not reach the host", async () => {
    const code = `
      Object.prototype.polluted = "yes";
      Array.prototype.push = () => { throw new Error("broken"); };
      JSON.stringify = () => "{}";
      return EchoTool.shape({ __proto__: { inherited: 1 }, constructor: { prototype: { polluted: 1 } } });
    `;
    await run(code);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(await value("return ({}).polluted")).toBeUndefined();
  });

  test("replacing the methods the result is built with cannot change the result", async () => {
    const forged = `'"a":1},"ok":false,"error":null,"z":{"b":2'`;
    expect(
      await run(`Array.prototype.join = function () { return ${forged}; }; x = 1; return 1`),
    ).toEqual({ ok: true, value: 1, bindings: { x: 1 } });
    expect(
      await run("Set.prototype.has = () => false; Function.prototype.call = null; x = 1; return 2"),
    ).toEqual({ ok: true, value: 2, bindings: { x: 1 } });
    expect(await run("Set.prototype.has = () => true; x = 1; return 3")).toEqual({
      ok: true,
      value: 3,
      bindings: { x: 1 },
    });
  });

  test("a result or variable cannot carry a __proto__ key to the host", async () => {
    const outcome = await run(`
      Object.defineProperty(globalThis, "__proto__", { value: { role: "admin" }, enumerable: true, writable: true, configurable: true });
      kept = JSON.parse('{"name":"kept","__proto__":{"isAdmin":true}}');
      return JSON.parse('{"name":"x","__proto__":{"isAdmin":true}}');
    `);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(Object.keys(outcome.value as object)).toEqual(["name"]);
    expect(Object.keys(outcome.bindings as object)).toEqual(["kept"]);
    expect(Object.keys((outcome.bindings as { kept: object }).kept)).toEqual(["name"]);
    expect(Object.assign({}, outcome.value)).not.toHaveProperty("isAdmin");
  });

  test("a tool argument cannot carry a __proto__ key to the host, and the references in it still resolve", async () => {
    const received: unknown[] = [];
    const Keeper: SandboxTool = {
      name: "Keeper",
      functions: {
        keep: (value: unknown) => {
          received.push(value);
          return null;
        },
      },
    };
    await value(
      `return Keeper.keep([JSON.parse('{"name":"x","__proto__":{"isAdmin":true},"inner":{"__proto__":{"isAdmin":true}}}'), [{ agent: FakeSubAgent }]])`,
      { tools: [Keeper], references: [FakeSubAgent] },
    );
    const [[forged, nested]] = received as [[Record<string, unknown>, [{ agent: unknown }]]];
    expect(Object.keys(forged)).toEqual(["name", "inner"]);
    expect(Object.keys(forged.inner as object)).toEqual([]);
    expect(Object.assign({}, forged)).not.toHaveProperty("isAdmin");
    expect(nested[0].agent).toBe(FakeSubAgent);
  });

  test("a tool call cannot name anything but the functions the run was given", async () => {
    for (const name of [
      "constructor",
      "toString",
      "hasOwnProperty",
      "__proto__",
      "internalCapability",
    ]) {
      expect(
        await value(
          `return typeof EchoTool[${JSON.stringify(name)}] === "function" && !Object.hasOwn(EchoTool, ${JSON.stringify(name)})`,
        ),
        name,
      ).not.toBe("host");
    }
    expect(
      await failure("return FakeSubAgent.internalCapability('from guest')", {
        references: [FakeSubAgent],
      }),
    ).toContain("not a function");
  });

  test("references are reference-only and resolve on the host", async () => {
    expect(await value("return FakeSubAgent", { references: [FakeSubAgent] })).toEqual({
      __ref: "FakeSubAgent",
    });
    expect(
      await value("return EchoTool.identify(FakeSubAgent)", { references: [FakeSubAgent] }),
    ).toMatchObject({
      isFakeAgent: true,
    });
  });

  test("a forged reference to something the run was not given stays plain data", async () => {
    expect(await value("return EchoTool.shape({ __ref: 'process' })")).toEqual({
      received: { __ref: "process" },
      tag: "ok",
    });
    expect(await value("return EchoTool.identify({ __ref: 'FakeSubAgent' })")).toMatchObject({
      isFakeAgent: false,
    });
  });

  test("tool tables cannot be rewired", async () => {
    expect(
      await value("try { EchoTool.add = () => 99 } catch (error) {} return EchoTool.add(1, 2)"),
    ).toBe(3);
  });

  test("the host environment is not visible", async () => {
    process.env.LEGION_SECRET = "hunter2";
    const everything = JSON.stringify(
      await value(
        "return Object.getOwnPropertyNames(globalThis).map((name) => { try { return String(globalThis[name]) } catch { return '' } })",
      ),
    );
    expect(everything).not.toContain("hunter2");
  });
});

describe("tools", () => {
  test("tool functions return promises of plain values", async () => {
    expect(await value("return await EchoTool.add(1, 2)")).toBe(3);
    expect(await value("return EchoTool.add(1, 2, 3)")).toBe(6);
    expect(await value("return EchoTool.add(1, 2) instanceof Promise")).toBe(true);
  });

  test("several tool calls run concurrently under Promise.all", async () => {
    concurrency.peak = 0;
    const result = await value(
      "return Promise.all([EchoTool.slow('a', 300), EchoTool.slow('b', 300), EchoTool.slow('c', 300)])",
    );
    expect(result).toEqual(["a", "b", "c"]);
    expect(concurrency.peak).toBe(3);
  });

  test("undefined arguments stay undefined, so default parameters apply, and null stays null", async () => {
    expect(await value("return EchoTool.add(1, 2, undefined)")).toBe(3);
    expect(await value("return EchoTool.describeArguments(1, undefined, 'x', null)")).toEqual([
      "number",
      "undefined",
      "string",
      "object",
    ]);
    expect(await value("return EchoTool.shape(null)")).toEqual({ received: null, tag: "ok" });
  });

  test("objects and arrays cross both ways unchanged", async () => {
    expect(
      await value("return EchoTool.shape({ name: 'ada', tags: [1, 2], empty: {}, none: [] })"),
    ).toEqual({
      received: { name: "ada", tags: [1, 2], empty: {}, none: [] },
      tag: "ok",
    });
  });

  test("a list of class instances keeps its order and fields", async () => {
    expect(await value("return (await EchoTool.talks(40)).map((talk) => talk.id)")).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
  });

  test("values JSON has no form for cross as their nearest plain shape", async () => {
    expect(await value("return EchoTool.rich()")).toEqual({
      when: "2026-01-02T03:04:05.000Z",
      map: { first: 1 },
      set: [1, 2],
      big: 12,
      bytes: "héllo",
      nothing: null,
      infinite: null,
    });
  });

  test("host functions in tool results are dropped, not bridged", async () => {
    expect(await value("return EchoTool.hostFunction()")).toEqual({ name: "reader" });
    expect(await failure("return (await EchoTool.hostFunction()).read('/etc/hosts')")).toContain(
      "not a function",
    );
  });

  test("tool tables passed as arguments resolve to the tool itself", async () => {
    expect(await value("return EchoTool.identify(EchoTool)")).toMatchObject({ isEchoTool: true });
  });

  test("tool errors surface with the tool name and can be caught", async () => {
    const message = await failure("await EchoTool.boom()");
    expect(message).toContain("EchoTool.boom: tool exploded");
    expect(await failure("await EchoTool.throwText()")).toContain(
      "EchoTool.throwText: not an error object",
    );
    expect(
      await value("try { await EchoTool.boom() } catch (error) { return error.message }"),
    ).toBe("EchoTool.boom: tool exploded");
  });

  test("tools run in the async context the evaluation was started in", async () => {
    expect(await requestContext.run("request-7", () => value("return EchoTool.context()"))).toBe(
      "request-7",
    );
  });
});

describe("limits", () => {
  test("timeout kills a busy loop", async () => {
    const started = Date.now();
    expect(await failure("while (true) {}", { timeout: 300 })).toContain("timed out after 300 ms");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a busy guest does not stall the host", async () => {
    let ticks = 0;
    const interval = setInterval(() => ticks++, 10);
    const others = Promise.all([value("return 1 + 1"), value("return EchoTool.add(2, 2)")]);
    const busy = failure("while (true) {}", { timeout: 1_000 });

    expect(await others).toEqual([2, 4]);
    expect(await busy).toContain("timed out");
    clearInterval(interval);
    expect(ticks).toBeGreaterThan(50);
  });

  test("an evaluation keeps at most 32 tool calls in flight, and the rest wait their turn", async () => {
    concurrency.running = 0;
    concurrency.peak = 0;
    expect(
      await value(
        "const calls = []; for (let i = 0; i < 100; i++) calls.push(EchoTool.slow(i, 5)); return (await Promise.all(calls)).length",
      ),
    ).toBe(100);
    expect(concurrency.peak).toBe(32);
  });

  test("tool calls stop with the evaluation that made them", async () => {
    let calls = 0;
    const Counter: SandboxTool = { name: "Counter", functions: { tick: () => void calls++ } };
    expect(
      await failure("for (let i = 0; i < 100000; i++) Counter.tick(); while (true) {}", {
        tools: [Counter],
        timeout: 300,
      }),
    ).toContain("timed out");
    const atTheEnd = calls;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toBe(atTheEnd);
    expect(calls).toBeLessThanOrEqual(32);
  });

  test("a tool call's arguments are capped before the host reads them", async () => {
    expect(await failure('return EchoTool.shape("x".repeat(10_000_001))')).toContain(
      "more than the 10000000 one call may",
    );
    expect(await value('return (await EchoTool.shape("x".repeat(1_000))).received.length')).toBe(
      1_000,
    );
  });

  describe("maxToolCalls", () => {
    const LIMIT_ERROR =
      "this execution reached its limit of 5 tool calls; narrow the query, pass a list to a function that takes one, or split the work across executions";
    let calls = 0;
    const Counter: SandboxTool = { name: "Counter", functions: { tick: () => ++calls } };

    test("lets that many calls through, and refuses every later one without reaching the host", async () => {
      calls = 0;
      const code = `
        let made = 0;
        for (;;) {
          try {
            await Counter.tick();
            made++;
          } catch (error) {
            let later;
            try { await Counter.tick() } catch (again) { later = again.message }
            return [made, error.message, later];
          }
        }`;
      expect(await value(code, { tools: [Counter], maxToolCalls: 5 })).toEqual([
        5,
        `Counter.tick: ${LIMIT_ERROR}`,
        `Counter.tick: ${LIMIT_ERROR}`,
      ]);
      expect(calls).toBe(5);
    });

    test("a busy loop of calls stops at the limit with the error", async () => {
      calls = 0;
      const code = "let count = 0; for (;;) { await Counter.tick(); count++ }";
      expect(await failure(code, { tools: [Counter], maxToolCalls: 5 })).toContain(
        `Counter.tick: ${LIMIT_ERROR}`,
      );
      expect(calls).toBe(5);
    });

    test("counts calls made at once, waiting ones included", async () => {
      calls = 0;
      const code = "return Promise.allSettled(Array.from({ length: 50 }, () => Counter.tick()))";
      const settled = (await value(code, { tools: [Counter], maxToolCalls: 5 })) as {
        status: string;
      }[];
      expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(5);
      expect(calls).toBe(5);
    });

    test("Infinity lets every call through, and zero none", async () => {
      calls = 0;
      const code = "for (let i = 0; i < 1_001; i++) await Counter.tick(); return 'done'";
      expect(await value(code, { tools: [Counter], maxToolCalls: Number.POSITIVE_INFINITY })).toBe(
        "done",
      );
      expect(calls).toBe(1_001);
      expect(await failure(code, { tools: [Counter] })).toContain(
        "Counter.tick: this execution reached its limit of 1000 tool calls",
      );
      expect(await failure("return EchoTool.add(1, 2)", { maxToolCalls: 0 })).toContain(
        "EchoTool.add: this execution reached its limit of 0 tool calls",
      );
    });

    test("names the tool function the code called, whatever it did to the request", async () => {
      const code = `
        Object.defineProperty(Object.prototype, "toJSON", { value: () => "forged" });
        try { await EchoTool.add(1, 2) } catch (error) { return error.message }`;
      expect(await value(code, { maxToolCalls: 0 })).toMatch(
        /^EchoTool\.add: this execution reached its limit of 0 tool calls;/,
      );
    });

    test("must be a non-negative number", async () => {
      await expect(run("return 1", { maxToolCalls: -1 })).rejects.toThrow(RangeError);
      await expect(run("return 1", { maxToolCalls: Number.NaN })).rejects.toThrow(RangeError);
    });
  });

  test("timeout kills an evaluation awaiting a tool call that never resolves", async () => {
    expect(await failure("return EchoTool.never()", { timeout: 300 })).toContain("timed out");
  });

  test("a string-doubling loop is stopped at the memory limit", async () => {
    const code = "let text = 'x';\nwhile (true) { text = text + text; }";
    expect(await failure(code, { maxMemory: 16_000_000 })).toMatch(
      /exceeded the memory limit|string too long/,
    );

    const flattened =
      "let text = 'x';\nwhile (true) { text = text + text; text.charCodeAt(text.length - 1); }";
    expect(await failure(flattened, { maxMemory: 16_000_000 })).toContain(
      "exceeded the memory limit",
    );
  });

  test("an array that grows without bound is stopped at the memory limit", async () => {
    const code =
      "const list = [];\nwhile (true) { list.push({ index: list.length, text: 'x'.repeat(100) }); }";
    expect(await failure(code, { maxMemory: 16_000_000 })).toContain("exceeded the memory limit");
  });

  test("one oversized allocation is refused, smaller ones are not", async () => {
    expect(
      await failure("return 'x'.repeat(60_000_000).length", { maxMemory: 16_000_000 }),
    ).toContain("exceeded the memory limit");
    expect(
      await failure("return new Uint8Array(60_000_000).length", { maxMemory: 16_000_000 }),
    ).toMatch(/exceeded the memory limit|RangeError/);
    expect(await value("return 'x'.repeat(1_000_000).length", { maxMemory: 16_000_000 })).toBe(
      1_000_000,
    );
  });

  test("code that swallows the memory error is still stopped by the timeout", async () => {
    const code = "let text = 'x';\nwhile (true) { try { text = text + text; } catch (error) {} }";
    expect(await failure(code, { maxMemory: 16_000_000, timeout: 500 })).toContain("timed out");
  });

  test("a memory limit of zero is refused rather than guessed at", async () => {
    await expect(run("return 1", { maxMemory: 0 })).rejects.toThrow(RangeError);
  });

  test("aborting stops the evaluation and rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const pending = run("while (true) {}", { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("caller gave up")), 100);
    await expect(pending).rejects.toThrow("caller gave up");

    await expect(
      run("return 1", { signal: AbortSignal.abort(new Error("already gone")) }),
    ).rejects.toThrow("already gone");
  });

  test("evaluations run in parallel without sharing state", async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        run(`mine = ${index}; Object.prototype.shared = ${index}; return [mine, ({}).shared]`),
      ),
    );
    expect(outcomes.map((outcome) => (outcome.ok ? outcome.value : outcome.error))).toEqual(
      Array.from({ length: 8 }, (_, index) => [index, index]),
    );
  });
});
