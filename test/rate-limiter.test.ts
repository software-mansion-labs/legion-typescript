import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  configure,
  defineAgent,
  findViolations,
  MemoryRateLimiter,
  MemoryStore,
  type Policy,
  RateLimitExceededError,
  type RateLimiter,
  type RunningAgent,
  resolveRateLimit,
  start,
} from "../src/index.js";
import { validatePolicy, validateRule } from "../src/rate-limiter.js";
import { evalAndContinue, returns, scriptedModel, withTokens } from "./support/scripted-model.js";
import { sleep, uniqueId } from "./support/stores.js";
import { NoToolAgent, SlowTool } from "./support/tools.js";

const limiter: RateLimiter = { enforce: async () => {} };
const otherLimiter: RateLimiter = { enforce: async () => {} };
const ip = { ip: "203.0.113.42" };
const otherIp = { ip: "198.51.100.7" };
const email = { email: "someone@example.com" };
const policy: Policy = { windowMs: 60_000, maxAgents: 2 };
const narrow: Policy = { windowMs: 1_000, maxAgents: 1 };
const OFF = { limiter: undefined, rules: [] };

const warnings: string[] = [];
const quiet = { info() {}, warn: (text: string) => void warnings.push(text), error() {} };

beforeEach(() => {
  warnings.length = 0;
  configure({ logger: quiet });
});
afterEach(() => configure({}));

describe("resolveRateLimit", () => {
  test("resolves to no limit when nothing is configured", () => {
    expect(resolveRateLimit()).toEqual(OFF);
    expect(resolveRateLimit({})).toEqual(OFF);
    expect(warnings).toEqual([]);
  });

  test("combines the configured limiter with the rules given at start", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(resolveRateLimit({ rules: [{ identity: ip, policy }] })).toEqual({
      limiter,
      rules: [{ identity: ip, policy }],
    });
  });

  test("a limiter given at start wins over the configured one", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(
      resolveRateLimit({ limiter: otherLimiter, rules: [{ identity: ip, policy }] }).limiter,
    ).toBe(otherLimiter);
  });

  test("fills a rule's missing policy from the configured default policy", () => {
    configure({ logger: quiet, rateLimit: { limiter, defaultPolicy: policy } });
    expect(
      resolveRateLimit({ rules: [{ identity: ip }, { identity: email, policy: narrow }] }).rules,
    ).toEqual([
      { identity: ip, policy },
      { identity: email, policy: narrow },
    ]);
  });

  test("throws when a rule has no policy and no default policy is set", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(() => resolveRateLimit({ rules: [{ identity: ip }] })).toThrow(
      "expected a rate-limit policy",
    );
  });

  test("throws with rules but no limiter", () => {
    expect(() => resolveRateLimit({ rules: [{ identity: ip, policy }] })).toThrow(
      "rules need a limiter",
    );
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(() =>
      resolveRateLimit({ limiter: undefined, rules: [{ identity: ip, policy }] }),
    ).toThrow("rules need a limiter");
  });

  test("resolves to no limit and warns with a limiter but no rules given", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(resolveRateLimit()).toEqual(OFF);
    expect(resolveRateLimit({ limiter: otherLimiter })).toEqual(OFF);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("runs without rate limiting");
  });

  test("resolves to no limit silently when opting out with empty rules", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(resolveRateLimit({ rules: [] })).toEqual(OFF);
    expect(warnings).toEqual([]);
  });

  test("validates rules even when no limiter is configured", () => {
    expect(() =>
      resolveRateLimit({ rules: [{ identity: "203.0.113.42" as never, policy }] }),
    ).toThrow("identity to be an object");
    expect(() => resolveRateLimit({ rules: [{ identity: ip, policy: { windowMs: 0 } }] })).toThrow(
      "windowMs",
    );
    expect(() => resolveRateLimit({ rules: ["ip" as never] })).toThrow(
      "expected a rate-limit rule",
    );
    expect(() => resolveRateLimit({ rules: { identity: ip, policy } as never })).toThrow(
      "expected rules to be an array",
    );
    expect(() => resolveRateLimit([{ identity: ip, policy }] as never)).toThrow(
      "expected rateLimit to be an object",
    );
  });

  test("warns about and ignores keys it does not know, in the options and in the configuration", () => {
    configure({
      logger: quiet,
      rateLimit: { limiter, rules: [{ identity: ip, policy }], policy } as never,
    });

    expect(resolveRateLimit({ identity: ip, policy } as never)).toEqual(OFF);
    expect(warnings.join("\n")).toContain(
      "rateLimit ignores unknown keys identity, policy; allowed keys are limiter, rules",
    );
    expect(warnings.join("\n")).toContain(
      "ignores unknown keys rules, policy; allowed keys are limiter, defaultPolicy",
    );

    expect(resolveRateLimit({ rules: [{ identity: email, policy: narrow }] }).rules).toEqual([
      { identity: email, policy: narrow },
    ]);
  });

  test("rejects rules that disagree on an identity value, and accepts one identity under several policies", () => {
    configure({ logger: quiet, rateLimit: { limiter } });
    expect(() =>
      resolveRateLimit({
        rules: [
          { identity: ip, policy },
          { identity: otherIp, policy: narrow },
        ],
      }),
    ).toThrow('rate-limit rules disagree on "ip": "203.0.113.42" vs "198.51.100.7"');
    expect(
      resolveRateLimit({
        rules: [
          { identity: ip, policy },
          { identity: ip, policy: narrow },
        ],
      }).rules,
    ).toHaveLength(2);
  });

  describe("inside an agent", () => {
    const inherited = {
      limiter,
      rules: [
        { identity: ip, policy },
        { identity: email, policy: narrow },
      ],
    };

    test("inherits the parent's resolved configuration without overrides, over the configured one", () => {
      configure({ logger: quiet, rateLimit: { limiter: otherLimiter } });
      expect(resolveRateLimit(undefined, inherited)).toEqual(inherited);
    });

    test("a sub-agent of a parent that opted out stays unlimited without a warning", () => {
      configure({ logger: quiet, rateLimit: { limiter, defaultPolicy: policy } });
      expect(resolveRateLimit(undefined, OFF)).toEqual(OFF);
      expect(warnings).toEqual([]);
    });

    test("rules given below a parent that opted out throw rather than re-enable it", () => {
      configure({ logger: quiet, rateLimit: { limiter, defaultPolicy: policy } });
      expect(() => resolveRateLimit({ rules: [{ identity: ip }] }, OFF)).toThrow(
        "parent agent runs without rate limiting",
      );
    });

    test("rules given at start replace the inherited rules as a whole, a limiter keeps them", () => {
      expect(resolveRateLimit({ rules: [{ identity: email, policy: narrow }] }, inherited)).toEqual(
        {
          limiter,
          rules: [{ identity: email, policy: narrow }],
        },
      );
      expect(resolveRateLimit({ limiter: otherLimiter }, inherited)).toEqual({
        limiter: otherLimiter,
        rules: inherited.rules,
      });
    });
  });
});

describe("policies and rules", () => {
  test("accepts a policy with every limit set, an unrestricted one, and zero limits", () => {
    validatePolicy({
      windowMs: 60_000,
      maxAgents: 10,
      maxRunningAgents: 2,
      maxTokens: 100_000,
      maxEvals: 30,
    });
    validatePolicy({ windowMs: 1 });
    validatePolicy({ windowMs: 1, maxAgents: 0, maxRunningAgents: 0, maxTokens: 0, maxEvals: 0 });
  });

  test("rejects a non-positive window, a bad limit, and anything that is not a policy", () => {
    for (const windowMs of [0, -1, 1.5, "60000", undefined]) {
      expect(() => validatePolicy({ windowMs })).toThrow(
        "expected windowMs to be a positive integer",
      );
    }
    for (const name of ["maxAgents", "maxRunningAgents", "maxTokens", "maxEvals"]) {
      for (const limit of [-1, 1.5, "10", null]) {
        expect(() => validatePolicy({ windowMs: 1, [name]: limit })).toThrow(
          `expected ${name} to be a non-negative integer`,
        );
      }
    }
    for (const value of [undefined, null, "policy", 60_000, []]) {
      expect(() => validatePolicy(value)).toThrow("expected a rate-limit policy");
    }
  });

  test("a rule needs an object identity and a valid policy; an empty identity is fine", () => {
    validateRule({ identity: {}, policy });
    validateRule({ identity: { ip: "203.0.113.42", tenant: 7 }, policy });
    expect(() => validateRule(undefined)).toThrow("expected a rate-limit rule");
    expect(() => validateRule({ identity: ["ip"], policy })).toThrow("identity to be an object");
    expect(() => validateRule({ identity: ip })).toThrow("expected a rate-limit policy");
    expect(() => validateRule({ identity: ip, policy: { windowMs: -1 } })).toThrow("windowMs");
  });

  test("findViolations: agent counts include the caller, tokens and evals are spent before the check", () => {
    const limits = { windowMs: 1, maxAgents: 2, maxRunningAgents: 1, maxTokens: 100, maxEvals: 3 };
    expect(findViolations({ agents: 2, running: 1, tokens: 99, evals: 2 }, limits)).toEqual([]);
    expect(findViolations({ agents: 3, running: 2, tokens: 100, evals: 3 }, limits)).toEqual([
      "maxAgents",
      "maxRunningAgents",
      "maxTokens",
      "maxEvals",
    ]);
    expect(findViolations({ agents: 50, tokens: 50_000 }, { windowMs: 1 })).toEqual([]);
    expect(findViolations({}, { windowMs: 1, maxTokens: 0, maxEvals: 0 })).toEqual([
      "maxTokens",
      "maxEvals",
    ]);
  });

  test("the error names the identity and what was exceeded", () => {
    const error = new RateLimitExceededError("agent-1", ip, policy, { agents: 3 }, ["maxAgents"]);
    expect(error.message).toBe('rate limit exceeded for {"ip":"203.0.113.42"}: maxAgents');
    expect(error).toMatchObject({
      agentId: "agent-1",
      identity: ip,
      policy,
      usage: { agents: 3 },
      violations: ["maxAgents"],
    });
  });
});

describe("MemoryRateLimiter", () => {
  const running: RunningAgent[] = [];
  afterEach(() => {
    for (const agent of running.splice(0)) agent.kill();
  });

  const identity = () => ({ ip: uniqueId("ip") });

  test("allows exactly maxAgents matching agents and rejects the next, which is not recorded", async () => {
    const memory = new MemoryRateLimiter();
    const rules = [{ identity: identity(), policy: { windowMs: 60_000, maxAgents: 2 } }];

    await memory.enforce("first", rules);
    await memory.enforce("second", rules);
    await memory.enforce("first", rules);
    await expect(memory.enforce("third", rules)).rejects.toMatchObject({
      violations: ["maxAgents"],
      usage: { agents: 3 },
    });
    await memory.enforce("second", rules);
  });

  test("a broader identity counts agents recorded with more specific ones", async () => {
    const memory = new MemoryRateLimiter();
    const group = identity();
    const windowed = { windowMs: 60_000, maxAgents: 1 };

    await memory.enforce("tenant-agent", [
      { identity: { ...group, tenant: "acme" }, policy: { windowMs: 60_000 } },
    ]);
    await expect(memory.enforce("other", [{ identity: group, policy: windowed }])).rejects.toThrow(
      RateLimitExceededError,
    );
    await memory.enforce("elsewhere", [{ identity: identity(), policy: windowed }]);
  });

  test("does not count agents whose start predates the window", async () => {
    const memory = new MemoryRateLimiter();
    const rules = [{ identity: identity(), policy: { windowMs: 40, maxAgents: 1 } }];
    await memory.enforce("first", rules);
    await sleep(60);
    await memory.enforce("second", rules);
  });

  test("reports the first violated rule in list order, and every violation of it", async () => {
    const memory = new MemoryRateLimiter();
    const first = identity();
    const second = { email: uniqueId() };
    const denyAll = { windowMs: 60_000, maxAgents: 0, maxTokens: 0 };

    const attempt = memory.enforce("agent", [
      { identity: first, policy: { windowMs: 60_000, maxAgents: 5 } },
      { identity: second, policy: denyAll },
      { identity: {}, policy: denyAll },
    ]);
    await expect(attempt).rejects.toMatchObject({
      identity: second,
      violations: ["maxAgents", "maxTokens"],
    });
  });

  test("counts the tokens and evals an agent's turns record, inside the window", async () => {
    const store = new MemoryStore();
    const memory = new MemoryRateLimiter({ store });
    const rules = [
      { identity: identity(), policy: { windowMs: 60_000, maxTokens: 30, maxEvals: 2 } },
    ];
    const Evaluating = defineAgent({ name: "EvaluatingAgent", description: "Evaluates." });
    const model = scriptedModel([
      withTokens(evalAndContinue("return 1"), 10),
      withTokens(returns("one"), 10),
      withTokens(evalAndContinue("return 2"), 5),
      withTokens(returns("two"), 5),
      returns("never"),
    ]);
    const agent = await start(Evaluating, {
      model,
      store,
      agentId: uniqueId(),
      rateLimit: { limiter: memory, rules },
    });
    running.push(agent as RunningAgent);

    expect(await agent.call("first")).toMatchObject({ status: "ok" });
    expect(await agent.call("second")).toMatchObject({ status: "ok" });
    expect(await agent.call("third")).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxTokens", "maxEvals"],
    });
    expect(await agent.eval("return 3")).toMatchObject({
      status: "cancel",
      violations: ["maxTokens", "maxEvals"],
    });
    expect(model.requests).toHaveLength(4);
  });

  test("maxRunningAgents counts agents mid-turn and frees the slot when the turn ends", async () => {
    const store = new MemoryStore();
    const memory = new MemoryRateLimiter({ store });
    const rules = [{ identity: identity(), policy: { windowMs: 60_000, maxRunningAgents: 1 } }];
    const Waiting = defineAgent({ name: "WaitingAgent", description: "Waits.", tools: [SlowTool] });
    const first = await start(Waiting, {
      store,
      agentId: uniqueId(),
      rateLimit: { limiter: memory, rules },
    });
    const second = await start(Waiting, {
      store,
      agentId: uniqueId(),
      rateLimit: { limiter: memory, rules },
    });
    running.push(first as RunningAgent, second as RunningAgent);

    const busy = first.eval("return SlowTool.wait(150)");
    await sleep(50);
    expect(await second.eval("return 1")).toEqual({
      status: "cancel",
      reason: "rate_limited",
      violations: ["maxRunningAgents"],
    });
    await busy;
    expect(await second.eval("return 1")).toMatchObject({ status: "ok" });
  });

  test("a running row whose agent is gone does not hold a slot", async () => {
    const store = new MemoryStore();
    const memory = new MemoryRateLimiter({ store });
    const rules = [{ identity: identity(), policy: { windowMs: 60_000, maxRunningAgents: 1 } }];

    await memory.enforce("crashed-mid-turn", rules);
    expect((await store.get("crashed-mid-turn"))?.status).toBe("running");
    const agent = await start(NoToolAgent, {
      store,
      agentId: uniqueId(),
      rateLimit: { limiter: memory, rules },
    });
    running.push(agent as RunningAgent);
    expect(await agent.eval("return 1")).toMatchObject({ status: "ok" });
  });

  test("usage limits need the agent to be saved in the limiter's store, and usage tracking", async () => {
    const store = new MemoryStore();
    const memory = new MemoryRateLimiter({ store });
    const tokens = [{ identity: identity(), policy: { windowMs: 60_000, maxTokens: 10 } }];

    await expect(
      start(NoToolAgent, { rateLimit: { limiter: memory, rules: tokens } }),
    ).rejects.toThrow(
      "rate-limit rules with maxTokens need the agent to be saved in the limiter's store",
    );
    await expect(
      start(NoToolAgent, {
        store: new MemoryStore(),
        agentId: uniqueId(),
        rateLimit: { limiter: memory, rules: tokens },
      }),
    ).rejects.toThrow("limiter's store");

    configure({ logger: quiet, trackUsage: false });
    await expect(
      start(NoToolAgent, {
        store,
        agentId: uniqueId(),
        rateLimit: { limiter: memory, rules: tokens },
      }),
    ).rejects.toThrow("need usage tracking");

    const agentsOnly = [{ identity: identity(), policy: { windowMs: 60_000, maxAgents: 1 } }];
    running.push(
      (await start(NoToolAgent, {
        rateLimit: { limiter: memory, rules: agentsOnly },
      })) as RunningAgent,
    );
  });
});
