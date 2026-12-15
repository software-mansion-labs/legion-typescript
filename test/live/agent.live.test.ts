import { deflateSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
  agentTool,
  defineAgent,
  defineTool,
  execute,
  image,
  llmGuard,
  start,
  Telemetry,
  text,
  Vault,
} from "../../src/index.js";
import { OrdersTool } from "../fixtures/orders-tool.js";
import { live } from "./support.js";

const TIMEOUT = 180_000;

function recordCode(): { code: string[]; stop(): void } {
  const code: string[] = [];
  const stop = Telemetry.attach((event) => {
    if (event.name === "sandbox.eval.start") code.push(String(event.metadata.code));
  });
  return { code, stop };
}

describe.skipIf(!live)("a live model", () => {
  test("an agent with one real tool answers from what the tool returns", {
    timeout: TIMEOUT,
  }, async () => {
    const SupportAgent = defineAgent({
      name: "LiveSupportAgent",
      description: "Helps a signed-in customer with their orders.",
      tools: [OrdersTool],
    });
    const recorded = recordCode();

    const outcome = await Vault.run({ currentUser: "ada" }, () =>
      execute(SupportAgent, "Where's the hoodie I ordered? Give me its order id, status and ETA."),
    );
    recorded.stop();

    console.log(
      `\n--- code the model wrote ---\n${recorded.code.join("\n--- next evaluation ---\n")}`,
    );
    console.log(`--- answer ---\n${JSON.stringify(outcome)}\n`);

    expect(outcome.status).toBe("ok");
    expect(recorded.code.join("\n")).toContain("OrdersTool.");
    const answer = String((outcome as { result: unknown }).result).toLowerCase();
    expect(answer).toContain("3");
    expect(answer).toContain("shipped");
    expect(answer).toContain("tomorrow");
  });

  test("returns a structured result matching a custom outputSchema", {
    timeout: TIMEOUT,
  }, async () => {
    const CityAgent = defineAgent<{ city: string; country: string; population: number }>({
      name: "LiveCityAgent",
      description: "Answers questions about cities with structured data.",
      outputSchema: {
        type: "object",
        required: ["city", "country", "population"],
        properties: {
          city: { type: "string" },
          country: { type: "string" },
          population: { type: "integer", description: "Approximate population of the city proper" },
        },
      },
    });

    const outcome = await execute(CityAgent, "Tell me about the capital of Poland.");
    console.log(`--- structured answer ---\n${JSON.stringify(outcome)}\n`);

    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    expect(outcome.result?.city).toMatch(/Warsaw|Warszawa/);
    expect(outcome.result?.country).toMatch(/Poland|Polska/);
    expect(outcome.result?.population).toBeGreaterThan(1_000_000);
  });

  test("describes an image sent as binary data", { timeout: TIMEOUT }, async () => {
    const VisionAgent = defineAgent({
      name: "LiveVisionAgent",
      description: "Describes images in one word.",
    });
    const outcome = await execute(VisionAgent, [
      text("What single colour fills this image? Answer with one lowercase word."),
      image(solidPng(48, [220, 20, 30]), "image/png"),
    ]);
    console.log(`--- image answer ---\n${JSON.stringify(outcome)}\n`);

    expect(outcome).toMatchObject({ status: "ok" });
    expect(String((outcome as { result: unknown }).result).toLowerCase()).toContain("red");
  });

  test("an orchestrator delegates to sub-agents and combines their results", {
    timeout: TIMEOUT,
  }, async () => {
    const FactsTool = defineTool({
      name: "FactsTool",
      functions: {
        /** The year a programming language first appeared, or null when unknown. */
        firstAppeared: (language: string) =>
          ({ typescript: 2012, elixir: 2012, lua: 1993 })[language.toLowerCase()] ?? null,
      },
    });
    const HistorianAgent = defineAgent({
      name: "HistorianAgent",
      description: "Looks up when a programming language first appeared and returns the year.",
      tools: [FactsTool],
    });
    const OrchestratorAgent = defineAgent({
      name: "OrchestratorAgent",
      description:
        "Answers questions about programming languages by delegating lookups to sub-agents.",
      tools: [agentTool({ agents: [HistorianAgent] })],
      sandboxTimeout: 120_000,
    });
    const recorded = recordCode();
    const started: string[] = [];
    const stop = Telemetry.attach(
      (event) => event.name === "agent.started" && started.push(String(event.metadata.agent)),
    );

    const outcome = await execute(
      OrchestratorAgent,
      "Ask your sub-agents when Lua and when TypeScript first appeared, then tell me how many years apart they are.",
    );
    recorded.stop();
    stop();

    console.log(`--- orchestrator code ---\n${recorded.code.join("\n--- next evaluation ---\n")}`);
    console.log(`--- orchestrator answer ---\n${JSON.stringify(outcome)}\n`);

    expect(outcome.status).toBe("ok");
    expect(started.filter((name) => name === "HistorianAgent").length).toBeGreaterThanOrEqual(1);
    expect(String((outcome as { result: unknown }).result)).toContain("19");
  });

  test("the model guard denies code the policy forbids and allows the rest", {
    timeout: TIMEOUT,
  }, async () => {
    const guard = llmGuard({
      policy: "Deny any code that calls OrdersTool.track. Allow everything else.",
    });
    const GuardedAgent = defineAgent({
      name: "LiveGuardedAgent",
      description: "Helps a signed-in customer with their orders.",
      tools: [OrdersTool],
      evalGuard: guard,
    });
    const agent = await start(GuardedAgent);
    const vault = { currentUser: "ada" };

    const denied = await agent.eval("return OrdersTool.track(3)", { vault });
    const allowed = await agent.eval("return (await OrdersTool.myOrders()).length", { vault });
    await agent.stop();
    console.log(
      `--- guard ---\ndenied: ${JSON.stringify(denied)}\nallowed: ${JSON.stringify(allowed)}\n`,
    );

    expect(denied).toMatchObject({
      status: "error",
      text: expect.stringContaining("refused by llmGuard"),
    });
    expect(allowed).toMatchObject({ status: "ok", text: expect.stringContaining("2") });
  });
});

// A square PNG of one colour, built by hand so the test needs no image file.
function solidPng(size: number, [red, green, blue]: [number, number, number]): Uint8Array {
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(size * 3, Buffer.from([red, green, blue])),
  ]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);

  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
