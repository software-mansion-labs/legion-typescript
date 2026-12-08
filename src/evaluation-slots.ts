import { AsyncLocalStorage } from "node:async_hooks";
import { availableParallelism } from "node:os";
import { currentConfiguration } from "./config.js";

interface Slot {
  held: boolean;
  waited: boolean;
}

let taken = 0;
const waiting: (() => void)[] = [];
const heldSlot = new AsyncLocalStorage<Slot>();

/**
 * Runs `work` once the process has an evaluation slot free, out of
 * `maxConcurrentEvaluations`, passing it the milliseconds of `timeout` the
 * wait left. Resolves to `undefined` when no slot frees up within `timeout`,
 * and rejects with the signal's reason when `signal` aborts first.
 *
 * Work started by a tool of an evaluation that still holds its slot, such as
 * a sub-agent's evaluation, runs on that slot: waiting for another would
 * deadlock once every slot's code waits on a sub-agent.
 */
export async function inEvaluationSlot<Result>(
  signal: AbortSignal | undefined,
  timeout: number,
  work: (remaining: number) => Promise<Result>,
): Promise<Result | undefined> {
  if (heldSlot.getStore()?.held) return work(timeout);

  const waitStarted = Date.now();
  const slot = await take(signal, timeout);
  if (!slot) return undefined;
  const remaining = slot.waited ? timeout - (Date.now() - waitStarted) : timeout;
  try {
    return await heldSlot.run(slot, () => work(remaining));
  } finally {
    slot.held = false;
    taken--;
    wakeWaiting();
  }
}

function limit(): number {
  return currentConfiguration().maxConcurrentEvaluations ?? availableParallelism();
}

function take(signal: AbortSignal | undefined, timeout: number): Promise<Slot | undefined> {
  signal?.throwIfAborted();
  if (waiting.length === 0 && taken < limit()) {
    taken++;
    return Promise.resolve({ held: true, waited: false });
  }

  return new Promise((resolve, reject) => {
    const leave = () => {
      const index = waiting.indexOf(wake);
      if (index >= 0) waiting.splice(index, 1);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const wake = () => {
      leave();
      taken++;
      resolve({ held: true, waited: true });
    };
    const onAbort = () => {
      leave();
      reject(signal?.reason);
    };
    const timer = Number.isFinite(timeout)
      ? setTimeout(() => {
          leave();
          resolve(undefined);
        }, timeout)
      : undefined;
    signal?.addEventListener("abort", onAbort, { once: true });
    waiting.push(wake);
  });
}

function wakeWaiting(): void {
  while (waiting.length > 0 && taken < limit()) waiting[0]?.();
}
