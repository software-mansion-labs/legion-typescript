import { currentConfiguration, logger } from "./config.js";
import { inspect } from "./messages.js";
import type { Store, UsageEntry } from "./store.js";
import { currentScope } from "./vault.js";

/**
 * The limits a rule enforces. `windowMs` is a rolling window; within it a
 * policy can limit agents started (`maxAgents`), tokens used (`maxTokens`)
 * and code evaluations run (`maxEvals`) by the agents matching an identity.
 * `maxRunningAgents` limits how many of them are mid-turn at once and ignores
 * the window. `0` allows none; a limit left out is not enforced.
 */
export interface Policy {
  windowMs: number;
  maxAgents?: number;
  maxRunningAgents?: number;
  maxTokens?: number;
  maxEvals?: number;
}

export type LimitName = "maxAgents" | "maxRunningAgents" | "maxTokens" | "maxEvals";

const LIMIT_NAMES: readonly LimitName[] = [
  "maxAgents",
  "maxRunningAgents",
  "maxTokens",
  "maxEvals",
];

/**
 * One rate-limit rule: the group it applies to and the limits it enforces.
 * Agents whose identities match share the limits; `{}` matches every agent.
 * A rule without a policy takes the configured default one.
 */
export interface Rule {
  identity: Readonly<Record<string, unknown>>;
  policy?: Policy;
}

export type CompleteRule = Rule & { policy: Policy };

/** What a limiter measured for the rule that denied a call. */
export interface MeasuredUsage {
  agents?: number;
  running?: number;
  tokens?: number;
  evals?: number;
}

/** Thrown by a `RateLimiter` when a rule denies a call. Legion catches it and cancels the turn. */
export class RateLimitExceededError extends Error {
  override readonly name = "RateLimitExceededError";

  constructor(
    readonly agentId: string,
    readonly identity: Readonly<Record<string, unknown>>,
    readonly policy: Policy,
    readonly usage: MeasuredUsage,
    readonly violations: LimitName[],
  ) {
    super(`rate limit exceeded for ${JSON.stringify(identity)}: ${violations.join(", ")}`);
  }
}

/**
 * Decides whether an agent may proceed under a list of rules. Legion calls
 * `enforce` when an agent starts and before every turn and `eval` call, so a
 * denied one never reaches the model.
 */
export interface RateLimiter {
  /**
   * Allows the call, counting the agent towards every rule from then on, or
   * throws `RateLimitExceededError` for the first rule, in order, that is
   * exceeded. Rules are allowed together or denied together. Any other error
   * propagates, so a limiter that cannot reach its state fails the agent
   * rather than silently allowing it.
   *
   * `spend.evals` is what an allowed call is about to spend. A limiter that
   * counts `maxEvals` records it along with the check, in the same atomic
   * step, so calls racing for the last evaluation cannot all be allowed.
   */
  enforce(agentId: string, rules: readonly CompleteRule[], spend?: Spend): Promise<void>;
  /**
   * Called when an agent starts with rules, with the store it will save to.
   * A limiter that counts what a store records throws here when the store is
   * not the one it reads.
   */
  checkStore?(store: Store | undefined, trackUsage: boolean, rules: readonly CompleteRule[]): void;
}

/** What an allowed call spends at once, for the limiter to record with its check. */
export interface Spend {
  /** The call runs one evaluation. */
  evals?: 1;
}

export interface RateLimitOptions {
  limiter?: RateLimiter;
  rules?: readonly Rule[];
}

export interface ResolvedRateLimit {
  limiter: RateLimiter | undefined;
  rules: readonly CompleteRule[];
}

const OFF: ResolvedRateLimit = { limiter: undefined, rules: [] };

export function validatePolicy(policy: unknown): asserts policy is Policy {
  if (!isRecord(policy)) {
    throw new TypeError(`expected a rate-limit policy, got: ${inspect(policy)}`);
  }
  if (!Number.isInteger(policy.windowMs) || (policy.windowMs as number) <= 0) {
    throw new RangeError(
      `expected windowMs to be a positive integer, got: ${inspect(policy.windowMs)}`,
    );
  }
  for (const name of LIMIT_NAMES) {
    const limit = policy[name];
    if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 0)) {
      throw new RangeError(`expected ${name} to be a non-negative integer, got: ${inspect(limit)}`);
    }
  }
}

export function validateRule(rule: unknown): asserts rule is CompleteRule {
  if (!isRecord(rule)) throw new TypeError(`expected a rate-limit rule, got: ${inspect(rule)}`);
  if (!isRecord(rule.identity)) {
    throw new TypeError(
      `expected a rule's identity to be an object, got: ${inspect(rule.identity)}`,
    );
  }
  validatePolicy(rule.policy);
}

/**
 * Resolves the limiter and rules to enforce: the configured limiter, then
 * what the agent the caller runs in resolved, then `overrides`. Each key
 * given in `overrides` replaces the inherited value wholesale. Rules without
 * a policy take the configured default policy.
 *
 * With no limiter and no rules, rate limiting is off. A limiter without
 * rules is off too, with a warning unless `overrides` passes `rules: []` on
 * purpose. Rules without a limiter throw, and so do rules that give one
 * identity key different values.
 */
export function resolveRateLimit(
  overrides?: RateLimitOptions,
  inherited: ResolvedRateLimit | undefined = currentScope().agent?.rateLimit,
): ResolvedRateLimit {
  if (overrides !== undefined && !isRecord(overrides)) {
    throw new TypeError(`expected rateLimit to be an object, got: ${inspect(overrides)}`);
  }
  const given = knownKeys(overrides ?? {}, ["limiter", "rules"], "rateLimit");

  const configured = currentConfiguration().rateLimit ?? {};
  if (!isRecord(configured)) {
    throw new TypeError(
      `expected the configured rateLimit to be an object, got: ${inspect(configured)}`,
    );
  }
  const application = knownKeys(
    configured,
    ["limiter", "defaultPolicy"],
    "configure({ rateLimit })",
  );

  let rules: unknown = inherited?.rules ?? [];
  if ("rules" in given) {
    if (!Array.isArray(given.rules)) {
      throw new TypeError(`expected rules to be an array, got: ${inspect(given.rules)}`);
    }
    rules = given.rules.map((rule: unknown) =>
      isRecord(rule) && rule.policy === undefined
        ? { ...rule, policy: application.defaultPolicy }
        : rule,
    );
  }

  const limiter = (
    "limiter" in given ? given.limiter : inherited ? inherited.limiter : application.limiter
  ) as RateLimiter | undefined;

  const complete = rules as CompleteRule[];
  for (const rule of complete) validateRule(rule);
  checkIdentitiesAgree(complete);

  if (complete.length === 0) {
    if (limiter && !("rules" in given)) {
      logger().warn(
        "A rate limiter is configured but no rules were given, so this agent runs without " +
          "rate limiting; pass `rateLimit: { rules: [...] }`, or `rules: []` to opt out on purpose",
      );
    }
    return OFF;
  }

  if (!limiter) {
    throw new TypeError(
      "rate-limit rules need a limiter - pass `rateLimit: { limiter }`, set one with " +
        "`configure({ rateLimit: { limiter } })`, or drop the rules when the parent agent " +
        "runs without rate limiting",
    );
  }

  return { limiter, rules: complete };
}

function knownKeys(
  options: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  source: string,
): Record<string, unknown> {
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    logger().warn(
      `${source} ignores unknown keys ${unknown.join(", ")}; allowed keys are ${allowed.join(", ")}`,
    );
  }
  return Object.fromEntries(Object.entries(options).filter(([key]) => allowed.includes(key)));
}

// A limiter records one group membership per agent, so two rules may share
// an identity key only with the same value.
function checkIdentitiesAgree(rules: readonly CompleteRule[]): void {
  const seen = new Map<string, string>();
  for (const rule of rules) {
    for (const [key, value] of Object.entries(rule.identity)) {
      const encoded = JSON.stringify(value);
      const previous = seen.get(key);
      if (previous !== undefined && previous !== encoded) {
        throw new TypeError(
          `rate-limit rules disagree on ${JSON.stringify(key)}: ${previous} vs ${encoded}`,
        );
      }
      seen.set(key, encoded);
    }
  }
}

/** The limits of `policy` that `usage` has reached. */
export function findViolations(usage: MeasuredUsage, policy: Policy): LimitName[] {
  // The agent counts include the caller's own row, hence `>`; tokens and
  // evals are spent before the check, hence `>=`.
  const violations: LimitName[] = [];
  if (policy.maxAgents !== undefined && (usage.agents ?? 0) > policy.maxAgents) {
    violations.push("maxAgents");
  }
  if (policy.maxRunningAgents !== undefined && (usage.running ?? 0) > policy.maxRunningAgents) {
    violations.push("maxRunningAgents");
  }
  if (policy.maxTokens !== undefined && (usage.tokens ?? 0) >= policy.maxTokens) {
    violations.push("maxTokens");
  }
  if (policy.maxEvals !== undefined && (usage.evals ?? 0) >= policy.maxEvals) {
    violations.push("maxEvals");
  }
  return violations;
}

/** The usage entry an evaluation counted at the check leaves, until the agent saves its own. */
export function spentEval(at: number): UsageEntry {
  return { at, evals: 1, messageIndex: null };
}

/** The limits among `rules` that are counted from what a store records. */
export function storeBackedLimits(rules: readonly CompleteRule[]): LimitName[] {
  return (["maxTokens", "maxEvals", "maxRunningAgents"] as const).filter((name) =>
    rules.some((rule) => rule.policy[name] !== undefined),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
