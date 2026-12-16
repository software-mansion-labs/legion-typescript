// @ts-check
// Runs one evaluation in a QuickJS guest on its own thread, so a busy guest
// never blocks the host and the host can stop it at any point by terminating
// the thread. Plain JavaScript on purpose: a worker is loaded by Node itself,
// with no TypeScript loader in front of it.

import { parentPort, workerData } from "node:worker_threads";
import { EvalFlags, JSException, MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";

if (!parentPort) throw new Error("javascript-worker must run as a worker thread");
const port = parentPort;

/** @type {{ wasm: WebAssembly.Module, prelude: string, setup: string, code: string, maxMemory: number | null, maxToolCalls: number }} */
const { wasm, prelude, setup, code, maxMemory, maxToolCalls } = workerData;

const PENDING = 0;
const SOURCE_NAME = "<input>";

// What one evaluation may have the host work on at once. Calls past it wait
// here, in this thread's capped heap, rather than in the host's.
const MAX_CALLS_IN_FLIGHT = 32;
const MAX_REQUEST_LENGTH = 10_000_000;

/** @type {Map<number, import("quickjs-wasi").Deferred>} */
const pendingCalls = new Map();
/** @type {{ id: number, request: string }[]} */
const waitingCalls = [];
let callsInFlight = 0;
let lengthInFlight = 0;
/** @type {Map<number, number>} */
const requestLengths = new Map();
let nextCallId = 0;
let toolCalls = 0;
let finished = false;

// In order: a call that does not fit waits, and so do the ones after it.
function sendWaitingCalls() {
  while (!finished && waitingCalls.length > 0 && callsInFlight < MAX_CALLS_IN_FLIGHT) {
    const next = /** @type {{ id: number, request: string }} */ (waitingCalls[0]);
    if (callsInFlight > 0 && lengthInFlight + next.request.length > MAX_REQUEST_LENGTH) return;
    waitingCalls.shift();
    callsInFlight++;
    lengthInFlight += next.request.length;
    requestLengths.set(next.id, next.request.length);
    port.postMessage({ type: "call", id: next.id, request: next.request });
  }
}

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
  // on its own time, so the guest can have several calls in flight. The
  // prelude also passes the tool function's name, for the errors given here.
  const hostBridge = runtime.newFunction("host", (requestHandle, labelHandle) => {
    const deferred = runtime.newPromise();
    const request = requestHandle.toString();
    if (request.length > MAX_REQUEST_LENGTH) {
      const error = `a tool call's arguments take ${request.length} characters as JSON, more than the ${MAX_REQUEST_LENGTH} one call may`;
      deferred.resolve(runtime.newString(JSON.stringify({ ok: false, error })));
      return deferred.handle;
    }
    if (toolCalls >= maxToolCalls) {
      const error = `${labelHandle.toString()}: this execution reached its limit of ${maxToolCalls} tool calls; narrow the query, pass a list to a function that takes one, or split the work across executions`;
      deferred.resolve(runtime.newString(JSON.stringify({ ok: false, error })));
      return deferred.handle;
    }
    toolCalls++;
    const id = nextCallId++;
    pendingCalls.set(id, deferred);
    waitingCalls.push({ id, request });
    sendWaitingCalls();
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
    callsInFlight--;
    lengthInFlight -= requestLengths.get(reply.id) ?? 0;
    requestLengths.delete(reply.id);
    sendWaitingCalls();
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
