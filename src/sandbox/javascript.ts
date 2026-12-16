import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { JAVASCRIPT_PRELUDE } from "./javascript-prelude.js";
import type { EvalOutcome, EvalRequest, Sandbox } from "./sandbox.js";

const MAX_CODE_BYTES = 64 * 1024;
const MEGABYTE = 1024 * 1024;
const WORKER_URL = new URL("./javascript-worker.js", import.meta.url);

/** How long a worker may take to load the guest before the evaluation counts as crashed. */
const STARTUP_TIMEOUT = 30_000;

const MEMORY_LIMIT_ERROR = "evaluation exceeded the memory limit and was killed";

const CONSTRAINTS = `\
- \`await\` works at the top level. \`return <expression>\` produces the result; code without a \`return\` produces the value of its last expression statement.
- Every tool function returns a promise - always \`await\` it. Run independent calls concurrently with \`Promise.all\`.
- Variables declared with \`const\` or \`let\` last for one execution. To keep a value for later executions, assign it to a global without declaring it (\`orders = await OrdersTool.myOrders()\`). Only JSON data (strings, numbers, booleans, null, arrays, plain objects) persists between runs. Functions do not, so define any helper in every execution that uses it.
- \`console\`, \`require\`, \`import\`, \`fetch\`, \`process\` and timers are not available - return values from your code instead of printing them.
- Tools are TypeScript functions on the host. Arguments and results cross as JSON: pass plain values and expect plain values back, with dates as ISO strings.
- Where a tool expects a reference to another tool or agent (for example \`AgentTool.call(PlannerAgent, task)\`), pass its global directly by name.
- Standard JavaScript built-ins are available (\`JSON\`, \`Math\`, \`Date\`, \`RegExp\`, \`Map\`, \`Set\`, \`Promise\`, array and string methods). There are no Node.js or browser APIs.`;

/**
 * Evaluates JavaScript in QuickJS compiled to WebAssembly, one worker thread
 * per evaluation.
 *
 * Generated code reaches the host only through the tools it is given. The
 * guest has the JavaScript language and nothing else - no `process`, modules,
 * network or timers - and everything crosses the boundary as JSON text. Each
 * evaluation gets a fresh guest on its own thread, so a busy one never blocks
 * the host; the host stops one that outlives its timeout by terminating the
 * thread, wherever it is - in a loop, or awaiting a tool - the guest's
 * allocator refuses memory past `maxMemory`, and the thread refuses the tool
 * calls past `maxToolCalls` itself, so they never reach the host.
 *
 * Variables are the globals the code creates, kept between evaluations as
 * JSON: functions and declared (`const`, `let`, `var`) variables do not
 * persist.
 */
export const javascriptSandbox: Sandbox = {
  language: "JavaScript",
  constraints: CONSTRAINTS,
  toolUsage:
    "Each tool below is implemented in TypeScript and exposed as a global object - call it as `await Name.function(...)` with positional arguments. Every tool function is async in the sandbox, whatever its source says.",
  codeFence: "js",

  // No parse here: it would run on the host with no limits. `execute` parses
  // inside the guest, where a syntax error comes back like any other.
  check(code) {
    if (!code.isWellFormed()) return "code is not well-formed Unicode";
    const size = Buffer.byteLength(code, "utf8");
    if (size > MAX_CODE_BYTES) return `code exceeds maximum size of ${MAX_CODE_BYTES} bytes`;
    return undefined;
  },

  bindingNames(bindings) {
    return isRecord(bindings) ? Object.keys(bindings).sort() : [];
  },

  async execute(request) {
    const refusal = this.check(request.code);
    if (refusal !== undefined) return { ok: false, error: refusal };
    if (!(request.maxMemory > 0)) {
      throw new RangeError("maxMemory must be a positive number of bytes, or Infinity");
    }
    if (!(request.maxToolCalls >= 0)) {
      throw new RangeError("maxToolCalls must be a non-negative number, or Infinity");
    }
    request.signal?.throwIfAborted();
    return evaluate(request, await guestModule());
  },
};

let compiledGuest: Promise<WebAssembly.Module> | undefined;

// Compiled once per process; every worker instantiates the same module.
function guestModule(): Promise<WebAssembly.Module> {
  compiledGuest ??= readFile(
    createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"),
  ).then((bytes) => WebAssembly.compile(bytes));
  return compiledGuest;
}

function evaluate(request: EvalRequest, wasm: WebAssembly.Module): Promise<EvalOutcome> {
  const tools = new Map(request.tools.map((tool) => [tool.name, tool]));
  const references = new Map<string, unknown>([
    ...tools,
    ...request.references.map((reference): [string, unknown] => [reference.name, reference]),
  ]);

  const setup = JSON.stringify(
    {
      tools: Object.fromEntries(
        request.tools.map((tool) => [tool.name, Object.keys(tool.functions)]),
      ),
      references: request.references.map((reference) => reference.name),
      bindings: isRecord(request.bindings) ? request.bindings : {},
    },
    wireReplacer,
  );

  const finiteMemory = Number.isFinite(request.maxMemory);

  const worker = new Worker(WORKER_URL, {
    workerData: {
      wasm,
      prelude: JAVASCRIPT_PRELUDE,
      setup,
      code: request.code,
      maxMemory: finiteMemory ? request.maxMemory : null,
      maxToolCalls: request.maxToolCalls,
    },
    stdout: true,
    stderr: true,
    // The guest's heap is capped by its allocator; this bounds the worker's
    // own JavaScript around it, which holds the JSON text going in and out.
    resourceLimits: finiteMemory
      ? { maxOldGenerationSizeMb: Math.max(64, Math.ceil((2 * request.maxMemory) / MEGABYTE)) }
      : undefined,
  });

  return new Promise<EvalOutcome>((resolve, reject) => {
    let settled = false;

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      settle();
    };

    const fail = (error: string) => finish(() => resolve({ ok: false, error }));

    let timer = setTimeout(
      () => fail("evaluation crashed: the sandbox did not start"),
      STARTUP_TIMEOUT,
    );

    const onAbort = () => finish(() => reject(request.signal?.reason));
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const onMessage = (message: WorkerMessage) => {
      if (message.type === "started") {
        clearTimeout(timer);
        if (Number.isFinite(request.timeout)) {
          timer = setTimeout(
            () => fail(`evaluation timed out after ${request.timeout} ms and was killed`),
            request.timeout,
          );
        }
      } else if (message.type === "call") {
        // Calls the guest made before it was stopped may still arrive.
        if (settled) return;
        void callTool(message.request, tools, references).then((response) => {
          if (!settled) worker.postMessage({ id: message.id, response });
        });
      } else {
        finish(() => resolve(outcome(message.response)));
      }
    };

    // Tools run on the host in the context this evaluation was started in,
    // not in whatever context the worker's port fires its events.
    worker.on("message", AsyncLocalStorage.bind(onMessage));

    worker.on("error", (error: NodeJS.ErrnoException) => {
      fail(
        error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? MEMORY_LIMIT_ERROR
          : `evaluation crashed: ${error.message}`,
      );
    });

    worker.on("exit", () => fail("evaluation crashed: the sandbox thread exited"));
  });
}

type WorkerMessage =
  | { type: "started" }
  | { type: "call"; id: number; request: string }
  | { type: "result"; response: string };

interface ToolCall {
  tool: string;
  function: string;
  arguments: unknown[];
  /** Where the guest passed undefined, which JSON turned into null. */
  missing: number[];
}

// The guest is not trusted to name what it calls: the tool and the function
// are looked up among the ones this evaluation was given.
async function callTool(
  requestText: string,
  tools: ReadonlyMap<string, EvalRequest["tools"][number]>,
  references: ReadonlyMap<string, unknown>,
): Promise<string> {
  let label = "tool call";
  try {
    const call = parseGuestJson(requestText, references) as ToolCall;

    label = `${call.tool}.${call.function}`;
    const tool = tools.get(call.tool);
    const hostFunction =
      tool && Object.hasOwn(tool.functions, call.function)
        ? (tool.functions[call.function] as (...parameters: unknown[]) => unknown)
        : undefined;
    if (typeof hostFunction !== "function") throw new Error("no such tool function");

    if (!Array.isArray(call.arguments) || !Array.isArray(call.missing)) {
      throw new Error("malformed call");
    }
    const missing = new Set(call.missing);
    const value = await hostFunction(
      ...call.arguments.map((argument, index) => (missing.has(index) ? undefined : argument)),
    );
    return `{"ok":true,"value":${JSON.stringify(value, wireReplacer) ?? "null"}}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return JSON.stringify({ ok: false, error: `${label}: ${message}` });
  }
}

const MALFORMED = "evaluation crashed: the sandbox returned a malformed result";

// The response is built inside the guest, so its shape is checked, and its
// `__proto__` keys dropped before they reach the application.
function outcome(responseText: string): EvalOutcome {
  let response: unknown;
  try {
    response = parseGuestJson(responseText);
  } catch {
    return { ok: false, error: MALFORMED };
  }
  if (!isRecord(response)) return { ok: false, error: MALFORMED };

  if (response.ok === true && isRecord(response.bindings)) {
    return { ok: true, value: response.value, bindings: response.bindings };
  }
  if (response.ok !== false || typeof response.error !== "string") {
    return { ok: false, error: MALFORMED };
  }
  if (/out of memory/i.test(response.error)) return { ok: false, error: MEMORY_LIMIT_ERROR };
  return { ok: false, error: response.error };
}

// Parses what the guest sent, with its `__proto__` keys dropped and each
// `{ __ref: name }` swapped for the host object of that name. The prelude's
// own `JSON.stringify` wrote the text, and it spells every key out, so the
// walk runs only on text that holds one of those keys.
function parseGuestJson(text: string, references?: ReadonlyMap<string, unknown>): unknown {
  const parsed: unknown = JSON.parse(text);
  const swaps = references !== undefined && references.size > 0 && text.includes('"__ref"');
  if (!swaps && !text.includes('"__proto__"')) return parsed;

  const swapped = (value: unknown): unknown =>
    swaps && isRecord(value) && typeof value.__ref === "string" && references.has(value.__ref)
      ? references.get(value.__ref)
      : value;
  const root = swapped(parsed);
  if (root !== parsed) return root;
  const pending: object[] = typeof parsed === "object" && parsed !== null ? [parsed] : [];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const record = next as Record<string, unknown>;
    if (Object.hasOwn(record, "__proto__")) Reflect.deleteProperty(record, "__proto__");
    for (const key of Object.keys(record)) {
      const value = record[key];
      const replacement = swapped(value);
      if (replacement !== value) record[key] = replacement;
      else if (typeof value === "object" && value !== null) pending.push(value);
    }
  }
  return parsed;
}

// What JSON has no form for: a Map crosses as an object, a Set as an array,
// bytes as text and a bigint as a number when it fits. JSON itself drops
// functions and undefined.
function wireReplacer(this: unknown, key: string, value: unknown): unknown {
  const original = (this as Record<string, unknown>)[key];
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (original instanceof Map) {
    return Object.fromEntries(
      [...original].map(([entryKey, entryValue]) => [String(entryKey), entryValue]),
    );
  }
  if (original instanceof Set) return [...original];
  if (ArrayBuffer.isView(original) && !(original instanceof DataView)) {
    return Buffer.from(original.buffer, original.byteOffset, original.byteLength).toString("utf8");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
