import {
  type CompleteRule,
  MemoryStore,
  RateLimitExceededError,
  type RateLimiter,
  type StorePayload,
} from "../../src/index.js";

/** A memory store that remembers every payload it was asked to save. */
export class RecordingStore extends MemoryStore {
  saves: StorePayload[] = [];
  failing = false;

  override async save(payload: StorePayload): Promise<void> {
    if (this.failing) throw new Error("store is down");
    this.saves.push(structuredClone(payload));
    await super.save(payload);
  }
}

/**
 * A memory store that claims ids as one shared across processes would: it
 * counts the claims this process holds, and refuses ids in `heldElsewhere`.
 */
export class ClaimingStore extends RecordingStore {
  readonly held = new Map<string, number>();
  readonly heldElsewhere = new Set<string>();
  readonly claims: string[] = [];

  async claim(agentId: string): Promise<boolean> {
    if (this.heldElsewhere.has(agentId)) return false;
    this.claims.push(agentId);
    this.held.set(agentId, (this.held.get(agentId) ?? 0) + 1);
    return true;
  }

  async release(agentId: string): Promise<void> {
    const count = this.held.get(agentId) ?? 0;
    if (count === 0) throw new Error(`released ${agentId}, which this process does not hold`);
    if (count === 1) this.held.delete(agentId);
    else this.held.set(agentId, count - 1);
  }
}

/** A limiter that records what it was asked and denies identities marked `deny`. */
export class ScriptedLimiter implements RateLimiter {
  enforced: { agentId: string; rules: readonly CompleteRule[] }[] = [];
  denied = new Set<string>();

  async enforce(agentId: string, rules: readonly CompleteRule[]): Promise<void> {
    this.enforced.push({ agentId, rules });
    for (const rule of rules) {
      const key = JSON.stringify(rule.identity);
      if (this.denied.has(key)) {
        throw new RateLimitExceededError(agentId, rule.identity, rule.policy, { tokens: 5 }, [
          "maxTokens",
        ]);
      }
    }
  }

  deny(identity: Record<string, unknown>): void {
    this.denied.add(JSON.stringify(identity));
  }
}

export function uniqueId(prefix = "agent"): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Resolves once `condition` holds, or fails after `timeout` milliseconds. */
export async function eventually(
  condition: () => boolean | Promise<boolean>,
  timeout = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await sleep(10);
  }
}
