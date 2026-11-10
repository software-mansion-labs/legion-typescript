import { describe, expect, test } from "vitest";
import {
  agentTool,
  defineAgent,
  defineTool,
  execute,
  javascriptSandbox,
  parallel,
  start,
  Vault,
} from "../src/index.js";
import {
  evalAndComplete,
  evalAndContinue,
  returns,
  scriptedModel,
} from "./support/scripted-model.js";
import { sleep } from "./support/stores.js";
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

  test("a stored undefined is a value, and the keys Evoca answers cannot be set", () => {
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

  test("a long-lived agent keeps the vault of where it was started, whoever calls it later", async () => {
    const agent = await Vault.run({ currentUser: "ada" }, () =>
      start(VaultAgent, {
        model: scriptedModel([
          evalAndComplete("return VaultTool.read('currentUser')"),
          evalAndComplete("return VaultTool.read('currentUser')"),
        ]),
      }),
    );

    expect(await agent.call("who?")).toEqual({ status: "ok", result: "ada" });
    expect(await Vault.run({ currentUser: "mallory" }, () => agent.call("and now?"))).toEqual({
      status: "ok",
      result: "ada",
    });
    await agent.stop();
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
    expect(result).toEqual({ status: "ok", result: ["grace", "acme"] });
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
    expect(delegated).toEqual({ status: "ok", result: ["ada", "ada"] });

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
      }),
    );

    if (!outcome.ok) throw new Error(outcome.error);
    const [vaultType, storageType, everything] = outcome.value as string[];
    expect([vaultType, storageType]).toEqual(["undefined", "undefined"]);
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain("ada");
  });

  test("code reads only what a tool chooses to return, and cannot change what tools see", async () => {
    const agent = await Vault.run({ currentUser: "ada" }, () => start(VaultAgent));
    const result = await agent.eval(`
      globalThis.currentUser = "mallory";
      globalThis.Vault = { get: () => "mallory" };
      return VaultTool.read("currentUser");
    `);
    await agent.stop();
    expect(result).toMatchObject({ status: "ok", text: expect.stringContaining('"ada"') });
  });
});
