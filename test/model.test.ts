import { readFileSync } from "node:fs";
import { createOpenAI } from "@ai-sdk/openai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test } from "vitest";
import {
  defineAgent,
  execute,
  image,
  imageUrl,
  lookup,
  registerProvider,
  start,
  text,
} from "../src/index.js";
import { message } from "../src/messages.js";
import { checkModel, generateObject } from "../src/model.js";
import { returns } from "./support/scripted-model.js";

function mockModel(objects: unknown[]) {
  const remaining = [...objects];
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-1",
    // Says it takes any URL as is, so the SDK does not go and download one.
    supportedUrls: { "*/*": [/.*/], "image/*": [/.*/] },
    doGenerate: async () => ({
      content: [
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "respond",
          input: JSON.stringify(remaining.shift()),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 12, noCache: 12, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    }),
  });
}

const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };

describe("AI SDK models", () => {
  test("asks for the object as a forced tool call and returns its arguments with the usage", async () => {
    const model = mockModel([{ answer: "42" }]);
    const response = await generateObject(model, {
      messages: [message("system", "Be brief."), message("user", "What is 6 x 7?")],
      schema,
    });

    expect(response.object).toEqual({ answer: "42" });
    expect(response.usage).toMatchObject({ inputTokens: 12, outputTokens: 5, totalTokens: 17 });

    const call = model.doGenerateCalls[0]!;
    expect(call.tools).toMatchObject([{ type: "function", name: "respond", inputSchema: schema }]);
    expect(call.toolChoice).toEqual({ type: "tool", toolName: "respond" });
    expect(call.prompt).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "What is 6 x 7?" }] },
    ]);
  });

  test("sends the conversation in order: the agent's steps as assistant text, results as user messages, images as files", async () => {
    const model = mockModel([{ answer: "a cat" }]);
    await generateObject(model, {
      messages: [
        message("system", "Describe."),
        message("user", [
          text("what is this?"),
          image(new Uint8Array([1, 2, 3]), "image/png"),
          imageUrl("https://example.com/cat.png"),
        ]),
        message("assistant", '{"action":"eval_and_continue","code":"return 1"}'),
        message("eval_result", "Code executed successfully."),
        message("error", "Code execution failed."),
      ],
      schema,
    });

    const [, user, assistant, result, error] = model.doGenerateCalls[0]!.prompt as any[];
    expect(user.role).toBe("user");
    expect(user.content[0]).toEqual({ type: "text", text: "what is this?" });
    expect(user.content[1]).toMatchObject({ type: "file", mediaType: "image/png" });
    expect(user.content[2]).toMatchObject({ type: "file" });
    expect(assistant).toEqual({
      role: "assistant",
      content: [{ type: "text", text: '{"action":"eval_and_continue","code":"return 1"}' }],
    });
    expect(result).toEqual({
      role: "user",
      content: [{ type: "text", text: "Code executed successfully." }],
    });
    expect(error.role).toBe("user");
  });

  test("an agent runs on an AI SDK model object", async () => {
    const agent = defineAgent({
      name: "SdkModelAgent",
      description: "Answers.",
      model: mockModel([returns("from the SDK")]),
    });
    expect(await execute(agent, "hello")).toEqual({ status: "ok", result: "from the SDK" });
  });

  test("a response without the tool call fails the request, which the executor retries", async () => {
    const silent = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "I would rather chat." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    await expect(
      generateObject(silent, { messages: [message("user", "hi")], schema }),
    ).rejects.toThrow("did not contain a call to the required tool");

    const agent = defineAgent({
      name: "SilentModelAgent",
      description: "Says nothing useful.",
      model: silent,
      maxRetries: 1,
    });
    expect(await execute(agent, "hello")).toEqual({
      status: "cancel",
      reason: "reached_max_retries",
    });
  });
});

describe("configuration errors", () => {
  // Asking the model again cannot fix them, so they fail the start or the
  // call with their cause instead of ending as a bare reached_max_retries.
  test("a model string that names no model or no installed provider fails the start", async () => {
    const Misspelled = defineAgent({ name: "Misspelled", description: "x", model: "gpt-5" });
    await expect(start(Misspelled, { agentId: undefined })).rejects.toThrow(
      'expected model to be a "provider:model" string, got: "gpt-5"',
    );
    const Uninstalled = defineAgent({
      name: "Uninstalled",
      description: "x",
      model: "nonexistent-provider:large",
    });
    await expect(execute(Uninstalled, "hi")).rejects.toThrow(
      'the model provider "nonexistent-provider" is not available',
    );
  });

  test("a missing API key fails the call instead of being retried", async () => {
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const requests: unknown[] = [];
    const provider = createOpenAI({
      fetch: async (...parameters) => {
        requests.push(parameters);
        throw new Error("no network in the offline suite");
      },
    });
    try {
      const Keyless = defineAgent({
        name: "Keyless",
        description: "x",
        model: provider("gpt-5.6-luna"),
        maxRetries: 3,
      });
      await expect(execute(Keyless, "hi")).rejects.toThrow(/API key is missing/);
      expect(requests).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
    }
  });

  test("a key or a model the provider refuses is a failed request, asked again like any other", async () => {
    let requests = 0;
    const refusing = new MockLanguageModelV4({
      doGenerate: async () => {
        requests++;
        throw Object.assign(new Error("Incorrect API key provided"), {
          name: "AI_APICallError",
          statusCode: 401,
        });
      },
    });
    const Refused = defineAgent({
      name: "Refused",
      description: "x",
      model: refusing,
      maxRetries: 2,
    });
    const agent = await start(Refused);
    try {
      expect(await agent.call("hi")).toEqual({ status: "cancel", reason: "reached_max_retries" });
      expect(requests).toBe(3);
      expect(lookup(agent.id)).toBe(agent);
    } finally {
      await agent.stop();
    }
  });

  test("a missing provider setting, or a provider built for another AI SDK, fails the call", async () => {
    let requests = 0;
    const unset = new MockLanguageModelV4({
      doGenerate: async () => {
        requests++;
        throw Object.assign(new Error("Azure OpenAI resource name setting is missing"), {
          name: "AI_LoadSettingError",
        });
      },
    });
    const Unset = defineAgent({ name: "Unset", description: "x", model: unset, maxRetries: 3 });
    await expect(execute(Unset, "hi")).rejects.toThrow("resource name setting is missing");
    expect(requests).toBe(1);

    const legacy = { specificationVersion: "v1", provider: "legacy", modelId: "old" };
    const Legacy = defineAgent({
      name: "Legacy",
      description: "x",
      model: legacy as unknown as MockLanguageModelV4,
      maxRetries: 3,
    });
    await expect(execute(Legacy, "hi")).rejects.toThrow("Unsupported model version v1");
  });
});

describe("provider:model strings", () => {
  test("resolve through a registered provider", async () => {
    const asked: string[] = [];
    registerProvider("acme", (modelId) => {
      asked.push(modelId);
      return mockModel([{ answer: "registered" }]);
    });

    const response = await generateObject("acme:small-1:preview", {
      messages: [message("user", "hi")],
      schema,
    });
    expect(response.object).toEqual({ answer: "registered" });
    expect(asked).toEqual(["small-1:preview"]);
  });

  test("the optional peers resolve from Legion: Anthropic and Google", async () => {
    await expect(checkModel("anthropic:claude-x")).resolves.toBeUndefined();
    await expect(checkModel("google:gemini-x")).resolves.toBeUndefined();

    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const name of ["@ai-sdk/anthropic", "@ai-sdk/google"]) {
      expect(manifest.peerDependencies[name]).toBe("^4.0.0");
      expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true });
    }
  });

  test("a provider that is neither registered nor installed says what to do", async () => {
    await expect(
      generateObject("nonexistent-provider:model", { messages: [], schema }),
    ).rejects.toThrow(
      'the model provider "nonexistent-provider" is not available: install @ai-sdk/nonexistent-provider, or register it with registerProvider()',
    );
  });

  test("anything that is not provider:model is refused", async () => {
    for (const reference of ["gpt-5", ":model", "provider:", ""]) {
      await expect(generateObject(reference, { messages: [], schema }), reference).rejects.toThrow(
        'expected model to be a "provider:model" string',
      );
    }
  });

  test("the offline suite never reaches the default provider", async () => {
    const agent = defineAgent({
      name: "DefaultModelAgent",
      description: "Runs on the default model.",
      maxRetries: 0,
    });
    expect(await execute(agent, "hello")).toEqual({
      status: "cancel",
      reason: "reached_max_retries",
    });
  });
});
