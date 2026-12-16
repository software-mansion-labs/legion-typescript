import { describe, expect, test } from "vitest";
import {
  AgentMismatchError,
  agentTool,
  defineAgent,
  defineTool,
  execute,
  javascriptSandbox,
  MemoryStore,
  parallel,
  resume,
  start,
  Vault,
} from "../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  returns,
  scriptedModel,
} from "./support/scripted-model.js";
import { sleep, uniqueId } from "./support/stores.js";
import { VaultTool } from "./support/tools.js";

const whoAmI = () => scriptedModel([evalAndComplete("return VaultTool.read('currentUser')")]);
const VaultAgent = defineAgent({
  name: "VaultReadingAgent",
  description: "Reads the vault.",
  tools: [VaultTool],
});

describe("Vault", () => {
  test("holds values for everything started inside run, and nothing outside it", async () => {
    expect(Vault.get("currentUser")).toBeUndefined();
    expect(Vault.has("currentUser")).toBe(false);
    expect(() => Vault.fetch("currentUser")).toThrow('Vault has no value for "currentUser"');

    const seen = await Vault.run({ currentUser: "ada" }, async () => {
      await sleep(5);
      return [Vault.get("currentUser"), Vault.fetch("currentUser"), Vault.has("currentUser")];
    });
    expect(seen).toEqual(["ada", "ada", true]);
    expect(Vault.get("currentUser")).toBeUndefined();
  });

  test("nested runs add to the values around them", () => {
    Vault.run({ currentUser: "ada", tenant: "acme" }, () => {
      Vault.run({ tenant: "globex", locale: "pl" }, () => {
        expect([Vault.get("currentUser"), Vault.get("tenant"), Vault.get("locale")]).toEqual([
          "ada",
          "globex",
          "pl",
        ]);
      });
      expect([Vault.get("tenant"), Vault.get("locale")]).toEqual(["acme", undefined]);
    });
  });

  test("concurrent requests never see each other's values", async () => {
    const results = await Promise.all(
      ["ada", "grace", "linus"].map((user, index) =>
        Vault.run({ currentUser: user }, async () => {
          await sleep(30 - index * 10);
          return execute(VaultAgent, "who am I?", { model: whoAmI() });
        }),
      ),
    );
    expect(results.map((result) => (result.status === "ok" ? result.result : result))).toEqual([
      "ada",
      "grace",
      "linus",
    ]);
  });

  test("a stored undefined is a value, and the keys Legion answers cannot be set", () => {
    Vault.run({ nothing: undefined, agentId: "forged", parentAgentId: "forged" }, () => {
      expect(Vault.has("nothing")).toBe(true);
      expect(Vault.fetch("nothing")).toBeUndefined();
      expect(Vault.get("agentId")).toBeUndefined();
      expect(Vault.has("parentAgentId")).toBe(false);
    });
  });
});

describe("the vault reaches tools wherever the agent runs", () => {
  test("a one-off execute inside Vault.run", async () => {
    const result = await Vault.run({ currentUser: "ada" }, () =>
      execute(VaultAgent, "who?", { model: whoAmI() }),
    );
    expect(result).toEqual({ status: "ok", result: "ada" });
  });

  test("a long-lived agent's tools read the vault of each caller, never an earlier one's", async () => {
    const agent = await Vault.run({ currentUser: "ada" }, () =>
      start(VaultAgent, {
        model: scriptedModel([
          evalAndComplete("return VaultTool.read('currentUser')"),
          evalAndComplete("return VaultTool.read('currentUser')"),
          evalAndComplete("return VaultTool.read('currentUser')"),
        ]),
      }),
    );

    expect(await Vault.run({ currentUser: "ada" }, () => agent.call("who?"))).toEqual({
      status: "ok",
      result: "ada",
    });
    expect(await Vault.run({ currentUser: "grace" }, () => agent.call("and now?"))).toEqual({
      status: "ok",
      result: "grace",
    });
    expect(await agent.call("and from nowhere?")).toEqual({ status: "ok", result: null });
    expect(
      await Vault.run({ currentUser: "grace" }, () =>
        agent.eval("return VaultTool.read('currentUser')"),
      ),
    ).toMatchObject({ text: expect.stringContaining('"grace"') });
    expect(await agent.eval("return VaultTool.read('currentUser')")).toMatchObject({
      text: expect.stringContaining("null"),
    });
    await agent.stop();
  });

  test("the vault an agent starts with stays with it, under each caller's and a call's own", async () => {
    const agent = await start(VaultAgent, {
      vault: { currentUser: "ada" },
      model: scriptedModel([
        evalAndComplete(
          "return [await VaultTool.read('currentUser'), await VaultTool.read('tenant')]",
        ),
        evalAndComplete("return VaultTool.read('currentUser')"),
      ]),
    });
    expect(
      await Vault.run({ currentUser: "mallory", tenant: "acme" }, () => agent.call("who?")),
    ).toEqual({ status: "ok", result: '["ada","acme"]' });
    expect(await agent.call("who now?", { vault: { currentUser: "grace" } })).toEqual({
      status: "ok",
      result: "grace",
    });
    await agent.stop();
  });

  test("execute on a live id answers as its caller, and refuses another definition", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("ticket");
    const live = await Vault.run({ currentUser: "ada" }, () =>
      start(VaultAgent, {
        agentId,
        store,
        model: scriptedModel([
          evalAndComplete("return VaultTool.read('currentUser')"),
          evalAndComplete("return VaultTool.read('currentUser')"),
        ]),
      }),
    );
    try {
      expect(
        await execute(VaultAgent, "who am I?", { agentId, store, vault: { currentUser: "bob" } }),
      ).toEqual({ status: "ok", result: "bob" });
      expect(
        await Vault.run({ currentUser: "bob" }, () =>
          execute(VaultAgent, "who am I?", { agentId, store }),
        ),
      ).toEqual({ status: "ok", result: "bob" });

      const ReadOnly = defineAgent({ name: "ReadOnlyAgent", description: "Reads." });
      const refused = execute(ReadOnly, "hi", { agentId, store });
      await expect(refused).rejects.toThrow(AgentMismatchError);
      await expect(refused).rejects.toThrow("belongs to the agent VaultReadingAgent");
    } finally {
      await live.stop();
    }
  });

  test("resume of a live agent takes equal vault values, in new objects, and refuses others", async () => {
    const store = new MemoryStore();
    const agentId = uniqueId("ticket");
    const ada = () => ({ id: 1, name: "ada", roles: ["admin"] });
    const live = await start(VaultAgent, { agentId, store, vault: { currentUser: ada() } });
    try {
      expect(await resume(agentId, { store, vault: { currentUser: ada() } })).toBe(live);
      expect(await resume(agentId, { store })).toBe(live);
      for (const other of [{ ...ada(), id: 2 }, { ...ada(), roles: ["admin", "owner"] }, "ada"]) {
        await expect(resume(agentId, { store, vault: { currentUser: other } })).rejects.toThrow(
          "was started with other vault values",
        );
      }
    } finally {
      await live.stop();
    }
  });

  test("the vault start option wins over the surrounding values, for an agent started outside a request", async () => {
    const result = await Vault.run({ currentUser: "ada", tenant: "acme" }, () =>
      execute(VaultAgent, "who?", {
        vault: { currentUser: "grace" },
        model: scriptedModel([
          evalAndComplete(
            "return [await VaultTool.read('currentUser'), await VaultTool.read('tenant')]",
          ),
        ]),
      }),
    );
    expect(result).toEqual({ status: "ok", result: '["grace","acme"]' });
    expect(
      await execute(VaultAgent, "who?", { vault: { currentUser: "linus" }, model: whoAmI() }),
    ).toEqual({ status: "ok", result: "linus" });
  });

  test("sub-agents and parallel runs inherit it", async () => {
    const Child = defineAgent({
      name: "VaultChildAgent",
      description: "Reads the vault.",
      tools: [VaultTool],
      model: (request) => whoAmI()(request),
    });
    const Parent = defineAgent({
      name: "VaultParentAgent",
      description: "Delegates.",
      tools: [agentTool({ agents: [Child] })],
    });

    const delegated = await Vault.run({ currentUser: "ada" }, () =>
      execute(Parent, "ask the child", {
        model: scriptedModel([
          evalAndComplete(
            'return (await AgentTool.parallel([[VaultChildAgent, "a"], [VaultChildAgent, "b"]])).result',
          ),
        ]),
      }),
    );
    expect(delegated).toEqual({ status: "ok", result: '["ada","ada"]' });

    const side = await Vault.run({ currentUser: "grace" }, () =>
      parallel([
        [Child, "a"],
        [Child, "b"],
      ]),
    );
    expect(side).toEqual({ status: "ok", result: ["grace", "grace"] });
  });

  test("a tool sees it across awaits, timers and concurrent tool calls", async () => {
    const seen: unknown[] = [];
    const Probe = defineTool({
      name: "Probe",
      description: "Probes.",
      functions: {
        async later(label: string) {
          await sleep(20);
          await new Promise((resolve) => setImmediate(resolve));
          seen.push([label, Vault.get("currentUser"), Vault.get("agentId") !== undefined]);
          return label;
        },
      },
    });
    const agent = defineAgent({ name: "ProbeAgent", description: "Probes.", tools: [Probe] });
    const model = scriptedModel([
      evalAndContinue("return Promise.all([Probe.later('a'), Probe.later('b')])"),
      returns("done"),
    ]);

    await Vault.run({ currentUser: "ada" }, () => execute(agent, "probe", { model }));
    expect(seen).toEqual([
      ["a", "ada", true],
      ["b", "ada", true],
    ]);
  });
});

describe("generated code cannot touch the vault", () => {
  test("nothing of it is reachable from the sandbox", async () => {
    const secret = `sk-${crypto.randomUUID()}`;
    const outcome = await Vault.run({ apiKey: secret, currentUser: "ada" }, () =>
      javascriptSandbox.execute({
        code: `
          const found = [];
          const visit = (value, depth) => {
            if (depth > 3 || value === null || (typeof value !== "object" && typeof value !== "function")) return;
            for (const name of Object.getOwnPropertyNames(value)) {
              let item;
              try { item = value[name]; } catch { continue; }
              if (typeof item === "string") found.push(item);
              else visit(item, depth + 1);
            }
          };
          visit(globalThis, 0);
          return [typeof Vault, typeof AsyncLocalStorage, found.join("\\n")];
        `,
        tools: [VaultTool],
        references: [],
        bindings: undefined,
        timeout: 10_000,
        maxMemory: 64_000_000,
        maxToolCalls: 1_000,
      }),
    );

    if (!outcome.ok) throw new Error(outcome.error);
    const [vaultType, storageType, everything] = outcome.value as string[];
    expect([vaultType, storageType]).toEqual(["undefined", "undefined"]);
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain("ada");
  });

  test("code reads only what a tool chooses to return, and cannot change what tools see", async () => {
    const agent = await start(VaultAgent, { vault: { currentUser: "ada" } });
    const result = await agent.eval(`
      globalThis.currentUser = "mallory";
      globalThis.Vault = { get: () => "mallory" };
      return VaultTool.read("currentUser");
    `);
    await agent.stop();
    expect(result).toMatchObject({ status: "ok", text: expect.stringContaining('"ada"') });
  });
});
