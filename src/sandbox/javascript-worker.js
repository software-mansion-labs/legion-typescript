// @ts-check
// Runs one evaluation in a QuickJS guest on its own thread, so a busy guest
// never blocks the host and the host can stop it at any point by terminating
// the thread. Plain JavaScript on purpose: a worker is loaded by Node itself,
// with no TypeScript loader in front of it.

import { parentPort, workerData } from "node:worker_threads";
import { EvalFlags, JSException, MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";

if (!parentPort) throw new Error("javascript-worker must run as a worker thread");
const port = parentPort;

/** @type {{ wasm: WebAssembly.Module, prelude: string, setup: string, code: string, maxMemory: number | null }} */
const { wasm, prelude, setup, code, maxMemory } = workerData;

const PENDING = 0;
const SOURCE_NAME = "<input>";

/** @type {Map<number, import("quickjs-wasi").Deferred>} */
const pendingCalls = new Map();
let nextCallId = 0;
let finished = false;

/** @param {string} response */
function finish(response) {
  if (finished) return;
  finished = true;
  port.postMessage({ type: "result", response });
}

/** @param {unknown} error */
function fail(error) {
  let message = `evaluation failed: ${String(error)}`;
  if (error instanceof Error) {
    const line = /<input>:(\d+)/.exec(error.stack ?? "")?.[1];
    message = `${error.name}: ${error.message}${line ? ` (line ${line})` : ""}`;
  }
  finish(JSON.stringify({ ok: false, error: message }));
}

/** @param {unknown} error */
function isSyntaxError(error) {
  return error instanceof JSException && error.name === "SyntaxError";
}

try {
  const runtime = await QuickJS.create({
    wasm,
    memoryLimit: maxMemory ?? undefined,
    // Below the WebAssembly stack itself, so runaway recursion is a
    // JavaScript error in the guest instead of a trap.
    maxStackSize: MAX_STACK_SIZE / 2,
    timezoneOffset: 0,
  });

  // The guest's only door: text in, a promise of text out. The host answers
  // on its own time, so the guest can have several calls in flight.
  const hostBridge = runtime.newFunction("host", (requestHandle) => {
    const deferred = runtime.newPromise();
    const id = nextCallId++;
    pendingCalls.set(id, deferred);
    port.postMessage({ type: "call", id, request: requestHandle.toString() });
    return deferred.handle;
  });

  const hooks = runtime.callFunction(
    runtime.evalCode(prelude, "prelude"),
    runtime.undefined,
    hostBridge,
  );
  const prepare = hooks.getProp("prepare");
  const complete = hooks.getProp("finish");
  runtime.callFunction(prepare, runtime.undefined, runtime.newString(setup)).dispose();

  port.postMessage({ type: "started" });

  // Generated code is read the way a REPL reads it. One expression is that
  // expression. Otherwise it is a script, whose value is that of its last
  // expression statement - unless it uses `return`, which makes it the body
  // of a function. All three can `await`.
  /** @type {import("quickjs-wasi").JSValueHandle} */
  let outcome;
  let wrapped = false;
  const asFunction = (/** @type {string} */ source) => {
    const defined = runtime.evalCode(source, SOURCE_NAME);
    return runtime.callFunction(defined, runtime.undefined);
  };
  try {
    outcome = asFunction(`(async () => (${code}\n))`);
  } catch (notAnExpression) {
    if (!isSyntaxError(notAnExpression)) throw notAnExpression;
    try {
      outcome = runtime.evalCode(code, SOURCE_NAME, EvalFlags.ASYNC);
      wrapped = true;
    } catch (notAScript) {
      if (!isSyntaxError(notAScript)) throw notAScript;
      outcome = asFunction(`(async () => {${code}\n})`);
    }
  }

  // With no call in flight, nothing the host does can settle the guest's
  // promise any more: say so now instead of waiting for the timeout.
  const drain = () => {
    runtime.executePendingJobs();
    if (!finished && pendingCalls.size === 0 && outcome.promiseState === PENDING) {
      fail(new Error("the code is waiting on a promise that can never settle"));
    }
  };

  runtime
    .resolvePromise(outcome)
    .then((result) => {
      const threw = "error" in result;
      const settled = threw ? result.error : result.value;
      // A script's promise resolves to its completion value in a wrapper.
      const value = !threw && wrapped ? settled.getProp("value") : settled;
      finish(
        runtime
          .callFunction(complete, runtime.undefined, threw ? runtime.true : runtime.false, value)
          .toString(),
      );
    })
    .catch(fail);

  port.on("message", (/** @type {{ id: number, response: string }} */ reply) => {
    const deferred = pendingCalls.get(reply.id);
    pendingCalls.delete(reply.id);
    if (!deferred || finished) return;
    try {
      deferred.resolve(runtime.newString(reply.response));
      drain();
    } catch (error) {
      fail(error);
    }
  });

  drain();
} catch (error) {
  fail(error);
}
