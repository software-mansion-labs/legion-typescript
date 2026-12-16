import { AsyncLocalStorage } from "node:async_hooks";
import { availableParallelism } from "node:os";
import { currentConfiguration } from "./config.js";

interface Slot {
  evaluations: number;
  principal: string | undefined;
}

interface Waiter {
  principal: string | undefined;
  parentAgentId: string | undefined;
  wake: (slot: Slot) => void;
}

let taken = 0;
const takenBy = new Map<string, number>();
const waiting: Waiter[] = [];
const heldSlot = new AsyncLocalStorage<Slot>();
const callerPrincipal = new AsyncLocalStorage<string | undefined>();
// The slot of each agent's evaluation under way, by agent id. An agent
// evaluates one request at a time, so it has at most one.
const slotOfAgent = new Map<string, Slot>();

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
 * Work started by a tool of an evaluation runs on that evaluation's slot
 * while the slot is taken, and an evaluation of `agent` runs on the slot of
 * its parent agent's evaluation, under way or queued ahead of it, even when
 * what started it is over, as for a long-lived sub-agent: waiting for
 * another slot would deadlock once every slot's code waits on a sub-agent.
 * So one slot can carry an evaluation and those of its descendants, and it
 * frees up when the last of them ends and nothing retains it.
 */
export async function inEvaluationSlot<Result>(
  signal: AbortSignal | undefined,
  timeout: number,
  work: (remaining: number) => Promise<Result>,
  agent?: { readonly agentId: string; readonly parentAgentId: string | undefined },
): Promise<Result | undefined> {
  const parentSlot =
    agent?.parentAgentId === undefined ? undefined : slotOfAgent.get(agent.parentAgentId);
  const shared = [heldSlot.getStore(), parentSlot].find(
    (slot) => slot !== undefined && slot.evaluations > 0,
  );
  if (shared) {
    shared.evaluations++;
    return onSlot(shared, agent?.agentId, () => work(timeout));
  }

  signal?.throwIfAborted();
  const principal = callerPrincipal.getStore();
  if (free(principal) && !waiting.some((waiter) => free(waiter.principal))) {
    return onSlot(grant(principal), agent?.agentId, () => work(timeout));
  }
  const waitStarted = Date.now();
  const slot = await waitForSlot(principal, agent?.parentAgentId, signal, timeout);
  if (!slot) return undefined;
  return onSlot(slot, agent?.agentId, () => work(timeout - (Date.now() - waitStarted)));
}

/**
 * Keeps the slot of the evaluation the caller runs in taken, as one more
 * evaluation on it would, until the returned function is called. Does
 * nothing outside a taken slot.
 */
export function retainSlot(): () => void {
  const slot = heldSlot.getStore();
  if (slot === undefined || slot.evaluations === 0) return () => {};
  slot.evaluations++;
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    slot.evaluations--;
    if (slot.evaluations === 0) release(slot);
  };
}

// `slot` already counts `work`, and is freed once no evaluation on it is left.
async function onSlot<Result>(
  slot: Slot,
  agentId: string | undefined,
  work: () => Promise<Result>,
): Promise<Result> {
  if (agentId !== undefined) {
    slotOfAgent.set(agentId, slot);
    for (const child of waiting.filter((waiter) => waiter.parentAgentId === agentId)) {
      slot.evaluations++;
      child.wake(slot);
    }
  }
  try {
    return await heldSlot.run(slot, work);
  } finally {
    if (agentId !== undefined && slotOfAgent.get(agentId) === slot) slotOfAgent.delete(agentId);
    slot.evaluations--;
    if (slot.evaluations === 0) release(slot);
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

function grant(principal: string | undefined): Slot {
  taken++;
  if (principal !== undefined) takenBy.set(principal, (takenBy.get(principal) ?? 0) + 1);
  return { evaluations: 1, principal };
}

function release(slot: Slot): void {
  taken--;
  if (slot.principal !== undefined) {
    const left = (takenBy.get(slot.principal) ?? 1) - 1;
    if (left === 0) takenBy.delete(slot.principal);
    else takenBy.set(slot.principal, left);
  }
  wakeWaiting();
}

function waitForSlot(
  principal: string | undefined,
  parentAgentId: string | undefined,
  signal: AbortSignal | undefined,
  timeout: number,
): Promise<Slot | undefined> {
  return new Promise((resolve, reject) => {
    const leave = () => {
      const index = waiting.indexOf(waiter);
      if (index >= 0) waiting.splice(index, 1);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const waiter: Waiter = {
      principal,
      parentAgentId,
      wake: (slot) => {
        leave();
        resolve(slot);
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
    next.wake(grant(next.principal));
  }
}
