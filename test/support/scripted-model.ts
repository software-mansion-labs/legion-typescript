import type { Message, ModelFunction, ModelRequest, ModelResponse } from "../../src/index.js";

export interface ActionObject {
  action: string;
  code: string;
  result: unknown;
}

type Step = unknown | ((request: ModelRequest) => unknown | Promise<unknown>);

export interface ScriptedModel extends ModelFunction {
  /** Every request the model received, in order. */
  requests: ModelRequest[];
  /** The content of the last message of each request: what the model was just told. */
  told: (string | Message["content"])[];
}

/**
 * A model that answers each request with the next step of a script. A step
 * is the object to answer with, an `Error` to fail the request with, a full
 * `{ object, usage }` response, or a function of the request returning any
 * of those. A script that runs out fails the test.
 */
export function scriptedModel(steps: Step[]): ScriptedModel {
  const remaining = [...steps];
  const model = (async (request: ModelRequest): Promise<ModelResponse> => {
    model.requests.push(request);
    model.told.push(request.messages.at(-1)?.content ?? "");
    if (remaining.length === 0) throw new Error("the scripted model ran out of steps");

    let step = remaining.shift();
    if (typeof step === "function")
      step = await (step as (request: ModelRequest) => unknown)(request);
    if (step instanceof Error) throw step;
    if (isResponse(step)) return step;
    return { object: step, usage: { totalTokens: 0 } };
  }) as ScriptedModel;
  model.requests = [];
  model.told = [];
  return model;
}

function isResponse(step: unknown): step is ModelResponse {
  return typeof step === "object" && step !== null && "object" in step && !("action" in step);
}

export const evalAndContinue = (code: string): ActionObject => ({
  action: "eval_and_continue",
  code,
  result: "",
});
export const evalAndComplete = (code: string): ActionObject => ({
  action: "eval_and_complete",
  code,
  result: "",
});
export const returns = (result: unknown): ActionObject => ({ action: "return", code: "", result });
export const done: ActionObject = { action: "done", code: "", result: "" };

/** A response with a token count, for usage assertions. */
export const withTokens = (object: unknown, totalTokens: number): ModelResponse => ({
  object,
  usage: { totalTokens },
});

export function resultText(value: string): string {
  return `Code executed successfully. Result:\n\`\`\`\n${value}\n\`\`\`\n`;
}

/** The value shown in an eval result, parsed back from the text the model reads. */
export function resultValue(text: string): unknown {
  const match =
    /^Code executed successfully\. Result:\n```\n([\s\S]*?)\n```\n(?:\nAvailable variables: .*)?$/.exec(
      text,
    );
  if (!match) throw new Error(`not a successful eval result: ${text}`);
  return match[1] === "undefined" ? undefined : JSON.parse(match[1] as string);
}
