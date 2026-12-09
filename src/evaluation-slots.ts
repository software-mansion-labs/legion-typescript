import { AsyncLocalStorage } from "node:async_hooks";
import { availableParallelism } from "node:os";
import { currentConfiguration } from "./config.js";

interface Slot {
  held: boolean;
  waited: boolean;
}

interface Waiter {
  principal: string | undefined;
  wake: () => void;
}

let taken = 0;
const takenBy = new Map<string, number>();
const waiting: Waiter[] = [];
const heldSlot = new AsyncLocalStorage<Slot>();
const callerPrincipal = new AsyncLocalStorage<string | undefined>();

/**
 * Runs `work` for `principal`: the evaluations it starts, queued ones
 * included, hold at most `maxEvaluationsPerPrincipal` slots at once.
 * `undefined` is nobody in particular, with no cap of its own.
 */
export function asPrincipal<Result>(principal: string | undefined, work: () => Result): Result {
  return callerPrincipal.run(principal, work);
}

/**
 * Runs `work` once the process has an evaluation slot free, out of
 * `maxConcurrentEvaluations`, and its principal one of its own, passing it
 * the milliseconds of `timeout` the wait left. Resolves to `undefined` when no slot frees up within `timeout`,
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

  const principal = callerPrincipal.getStore();
  const waitStarted = Date.now();
  const slot = await take(principal, signal, timeout);
  if (!slot) return undefined;
  const remaining = slot.waited ? timeout - (Date.now() - waitStarted) : timeout;
  try {
    return await heldSlot.run(slot, () => work(remaining));
  } finally {
    slot.held = false;
    taken--;
    if (principal !== undefined) {
      const left = (takenBy.get(principal) ?? 1) - 1;
      if (left === 0) takenBy.delete(principal);
      else takenBy.set(principal, left);
    }
    wakeWaiting();
  }
}

function limit(): number {
  return currentConfiguration().maxConcurrentEvaluations ?? availableParallelism();
}

function free(principal: string | undefined): boolean {
  if (taken >= limit()) return false;
  if (principal === undefined) return true;
  const own =
    currentConfiguration().maxEvaluationsPerPrincipal ?? Math.max(1, Math.floor(limit() / 2));
  return (takenBy.get(principal) ?? 0) < own;
}

function grant(principal: string | undefined): void {
  taken++;
  if (principal !== undefined) takenBy.set(principal, (takenBy.get(principal) ?? 0) + 1);
}

function take(
  principal: string | undefined,
  signal: AbortSignal | undefined,
  timeout: number,
): Promise<Slot | undefined> {
  signal?.throwIfAborted();
  if (free(principal) && !waiting.some((waiter) => free(waiter.principal))) {
    grant(principal);
    return Promise.resolve({ held: true, waited: false });
  }

  return new Promise((resolve, reject) => {
    const leave = () => {
      const index = waiting.indexOf(waiter);
      if (index >= 0) waiting.splice(index, 1);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const waiter: Waiter = {
      principal,
      wake: () => {
        leave();
        grant(principal);
        resolve({ held: true, waited: true });
      },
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
    waiting.push(waiter);
  });
}

function wakeWaiting(): void {
  for (
    let next = waiting.find((waiter) => free(waiter.principal));
    next;
    next = waiting.find((waiter) => free(waiter.principal))
  ) {
    next.wake();
  }
}
