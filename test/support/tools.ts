import { setTimeout as delay } from "node:timers/promises";
import { defineAgent, defineTool, Vault } from "../../src/index.js";

export const MathTool = defineTool({
  name: "MathTool",
  functions: {
    /** Adds two numbers. */
    add: (first: number, second: number) => first + second,
    /** Multiplies two numbers. */
    multiply: (first: number, second: number) => first * second,
  },
});

export const VaultTool = defineTool({
  name: "VaultTool",
  description: "VaultTool - reads per-request values.\n\n- `read(key)` - the value under the key.",
  functions: {
    read: (key: string) => Vault.get(key) ?? null,
    agentId: () => Vault.get("agentId") ?? null,
    parentAgentId: () => Vault.get("parentAgentId") ?? null,
  },
});

export const SlowTool = defineTool({
  name: "SlowTool",
  description: "SlowTool - waits.\n\n- `wait(milliseconds)` - resolves after that long.",
  functions: {
    wait: (milliseconds: number) => delay(milliseconds, "waited", { signal: Vault.signal() }),
  },
});

export const MathAgent = defineAgent({
  name: "MathAgent",
  description: "Does arithmetic.",
  tools: [MathTool],
});

export const NoToolAgent = defineAgent({
  name: "NoToolAgent",
  description: "Answers without tools.",
});
