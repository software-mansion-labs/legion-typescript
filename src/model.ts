import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JSONSchema7, LanguageModel, ModelMessage } from "ai";
import type { JsonSchema } from "./agent.js";
import type { ContentPart, Message } from "./messages.js";

export interface ModelRequest {
  /** The conversation, system prompt first. */
  messages: readonly Message[];
  /** JSON Schema of the object the model must answer with. */
  schema: JsonSchema;
  signal?: AbortSignal;
}

export interface ModelResponse {
  /** The object the model answered with; anything that is not an object is retried. */
  object: unknown;
  /** Token counts as the provider reported them. */
  usage?: Readonly<Record<string, unknown>>;
}

/** Answers a request for a structured object. The whole of what Evoca needs from a model. */
export type ModelFunction = (request: ModelRequest) => Promise<ModelResponse>;

/**
 * A `provider:model` string, an AI SDK language model, or a function that
 * answers requests itself - a test double, a router, another SDK.
 */
export type ModelReference = string | Exclude<LanguageModel, string> | ModelFunction;

type Provider = (modelId: string) => Exclude<LanguageModel, string>;

const providers = new Map<string, Provider>();

/**
 * Makes `name:model` strings resolve to `provider(model)`. Providers that
 * ship as `@ai-sdk/<name>` need no registration - the package is loaded on
 * first use.
 */
export function registerProvider(name: string, provider: Provider): void {
  providers.set(name, provider);
}

export async function generateObject(
  model: ModelReference,
  request: ModelRequest,
): Promise<ModelResponse> {
  if (typeof model === "function") return model(request);

  const { generateText, jsonSchema, tool } = await import("ai");
  const languageModel = typeof model === "string" ? await languageModelFor(model) : model;

  const instructions = request.messages
    .filter((entry) => entry.role === "system")
    .map((entry) => (typeof entry.content === "string" ? entry.content : ""))
    .join("\n\n");

  // The object is asked for as the arguments of a forced tool call rather
  // than as a JSON response: a model answering in JSON treats it as its
  // final answer and is prone to skip the step it was asked to take, while a
  // tool call is the shape models are trained to act through.
  const result = await generateText({
    model: languageModel,
    instructions: instructions || undefined,
    messages: request.messages.filter((entry) => entry.role !== "system").map(modelMessage),
    tools: {
      respond: tool({
        description: "Respond with this object.",
        inputSchema: jsonSchema(request.schema as JSONSchema7),
      }),
    },
    toolChoice: { type: "tool", toolName: "respond" },
    abortSignal: request.signal,
  });

  return { object: result.toolCalls[0]?.input, usage: { ...result.usage } };
}

/**
 * Loads the provider of a `provider:model` string, so that a typo or a
 * provider package that is not installed fails when an agent starts.
 */
export async function checkModel(model: ModelReference): Promise<void> {
  if (typeof model === "string") await languageModelFor(model);
}

// Statuses a provider answers when the application's setup is wrong: a key
// it refuses, or a model it does not have.
const SETUP_STATUSES = new Set([401, 403, 404]);

/**
 * Whether a model request failed on the application's setup - no API key, a
 * key the provider refuses, a model it does not have - which asking again
 * cannot fix.
 */
export function isConfigurationError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, statusCode, lastError } = error as {
    name?: unknown;
    statusCode?: unknown;
    lastError?: unknown;
  };
  if (name === "AI_RetryError") return isConfigurationError(lastError);
  if (name === "AI_LoadAPIKeyError" || name === "AI_NoSuchModelError") return true;
  return name === "AI_APICallError" && SETUP_STATUSES.has(statusCode as number);
}

async function languageModelFor(reference: string): Promise<Exclude<LanguageModel, string>> {
  const separator = reference.indexOf(":");
  if (separator <= 0 || separator === reference.length - 1) {
    throw new TypeError(
      `expected model to be a "provider:model" string, got: ${JSON.stringify(reference)}`,
    );
  }
  const providerName = reference.slice(0, separator);
  const modelId = reference.slice(separator + 1);

  let provider = providers.get(providerName);
  if (!provider) {
    provider = await importProvider(providerName);
    providers.set(providerName, provider);
  }
  return provider(modelId);
}

// Every AI SDK provider package exports its default instance under the
// provider's name: `openai` from `@ai-sdk/openai`, `anthropic` from
// `@ai-sdk/anthropic`. One the application installed may be out of Evoca's
// own reach, as in a pnpm workspace, so it is also looked up from where the
// application runs.
async function importProvider(name: string): Promise<Provider> {
  // Spelled out so a bundler includes the provider of the default model.
  if (name === "openai") return (await import("@ai-sdk/openai")).openai;

  const packageName = `@ai-sdk/${name}`;
  let exported: Record<string, unknown>;
  try {
    exported = (await import(packageName).catch(async (notHere: unknown) => {
      let path: string;
      try {
        path = createRequire(join(process.cwd(), "package.json")).resolve(packageName);
      } catch {
        throw notHere;
      }
      return import(pathToFileURL(path).href);
    })) as Record<string, unknown>;
  } catch (cause) {
    throw new Error(
      `the model provider "${name}" is not available: install ${packageName}, ` +
        "or register it with registerProvider()",
      { cause },
    );
  }

  const exportName = name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  const provider = exported[exportName];
  if (typeof provider !== "function") {
    throw new Error(
      `${packageName} has no export named ${exportName}; register it with registerProvider()`,
    );
  }
  return provider as Provider;
}

function modelMessage(entry: Message): ModelMessage {
  if (entry.role === "assistant") {
    return { role: "assistant", content: typeof entry.content === "string" ? entry.content : "" };
  }
  if (typeof entry.content === "string") return { role: "user", content: entry.content };
  return { role: "user", content: entry.content.map(modelPart) };
}

type UserPart = Exclude<Extract<ModelMessage, { role: "user" }>["content"], string>[number];

function modelPart(part: ContentPart): UserPart {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      return { type: "file", data: part.data, mediaType: part.mediaType };
    case "image_url":
      return { type: "file", data: new URL(part.url), mediaType: "image" };
    case "file":
      return {
        type: "file",
        data: part.data,
        mediaType: part.mediaType,
        filename: part.filename,
      };
  }
}
