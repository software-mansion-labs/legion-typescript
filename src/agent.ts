import type { AgentConfig } from "./config.js";
import { logger, pickConfig } from "./config.js";
import { inspect } from "./messages.js";
import { checkGlobalName, type Tool } from "./tool.js";

export type ActionType = "eval_and_continue" | "eval_and_complete" | "return" | "done";

export const ACTION_TYPES: readonly ActionType[] = [
  "eval_and_continue",
  "eval_and_complete",
  "return",
  "done",
];

export type JsonSchema = Readonly<Record<string, unknown>>;

/** The schema of an agent defined without one: its result is text, and a value its code finishes with is written as JSON. */
export const TEXT_OUTPUT: JsonSchema = Object.freeze({ type: "string" });

export interface AgentDefinition extends Partial<AgentConfig> {
  /**
   * Names the agent in logs, in a store, and as the global a parent agent's
   * code passes to `AgentTool`. Unique in the application: a stored
   * conversation is resumed by the agent of the same name.
   */
  name: string;
  /** The agent's job description. It opens the system prompt. */
  description: string;
  /** What the agent can use from the code it writes. */
  tools?: readonly Tool[];
  /**
   * Replaces the generated system prompt for in-app runs. Over MCP the
   * instructions are always generated.
   */
  systemPrompt?: string | (() => string);
  /**
   * JSON Schema of the result the agent returns. Default: a string. A result
   * the agent's code finishes with that does not match a schema given here
   * goes back to the model to fix, like a failed evaluation.
   */
  outputSchema?: JsonSchema;
  /**
   * The actions the model may answer with. Default: all four. An agent
   * without the two `eval_*` actions runs no code, so it cannot be served
   * over MCP.
   */
  actionTypes?: readonly ActionType[];
}

/**
 * An agent definition: who the agent is, what it can use, and how it runs.
 * Create one with `defineAgent`, then run it with `execute` or `start`.
 */
export class Agent<Output = string> {
  readonly name: string;
  readonly description: string;
  readonly tools: readonly Tool[];
  readonly systemPrompt: string | (() => string) | undefined;
  readonly outputSchema: JsonSchema;
  readonly actionTypes: readonly ActionType[];
  /** The agent's own settings, before `configure` and start options are layered in. */
  readonly config: Partial<AgentConfig>;

  /** Carries the result type; never set. */
  declare readonly output?: Output;

  /** Use `defineAgent`. */
  constructor(definition: AgentDefinition) {
    const { name, description, tools, systemPrompt, outputSchema, actionTypes, ...settings } =
      definition;

    if (typeof name !== "string" || name === "") {
      throw new TypeError("an agent must have a name");
    }
    // Code passes an agent to AgentTool by a global of its name.
    checkGlobalName("an agent's", name);
    if (name === "Help")
      throw new TypeError("an agent cannot be named Help, the built-in Help tool");
    if (typeof description !== "string" || description.trim() === "") {
      throw new TypeError(`${name} must have a description: it is the agent's job description`);
    }

    const names = [...(tools ?? []).map((tool) => tool.name), "Help"];
    const repeated = names.find((toolName, index) => names.indexOf(toolName) !== index);
    if (repeated !== undefined) {
      throw new TypeError(
        repeated === "Help"
          ? `${name} lists a tool named Help, which is the name of the built-in Help tool`
          : `${name} lists more than one tool named ${repeated}; code reaches a tool by its name`,
      );
    }
    const shadowed = (tools ?? [])
      .flatMap((tool) => tool.references)
      .find((reference) => names.includes(reference.name));
    if (shadowed !== undefined) {
      throw new TypeError(
        `${name} lists a tool named ${shadowed.name} and reaches an agent of that name; ` +
          "code reaches both by their name, so rename one",
      );
    }

    if (
      actionTypes !== undefined &&
      (!Array.isArray(actionTypes) ||
        actionTypes.length === 0 ||
        !actionTypes.every((type) => ACTION_TYPES.includes(type)) ||
        new Set(actionTypes).size !== actionTypes.length)
    ) {
      throw new TypeError(
        `${name}'s actionTypes must list some of ${ACTION_TYPES.join(", ")}, each once; got: ${inspect(actionTypes)}`,
      );
    }

    this.name = name;
    this.description = description;
    this.tools = [...(tools ?? [])];
    this.systemPrompt = systemPrompt;
    this.outputSchema = outputSchema ?? TEXT_OUTPUT;
    this.actionTypes = actionTypes ?? ACTION_TYPES;
    this.config = pickConfig(settings);
  }

  /** In a tool argument, an agent stands for itself by name. */
  toJSON(): { __ref: string } {
    return { __ref: this.name };
  }
}

const definedAgents = new Map<string, Agent<unknown>>();

/**
 * Defines an agent.
 *
 *     export const SupportAgent = defineAgent({
 *       name: "SupportAgent",
 *       description: "Helps a signed-in customer with their orders.",
 *       tools: [OrdersTool],
 *     });
 *
 * Pass the result type when `outputSchema` describes something other than a
 * string: `defineAgent<{ summary: string }>({ ... })`.
 */
export function defineAgent<Output = string>(definition: AgentDefinition): Agent<Output> {
  const agent = new Agent<Output>(definition);
  if (definedAgents.has(agent.name)) {
    logger().warn(
      `An agent named ${agent.name} was already defined; its stored conversations now resume with the newer definition`,
    );
  }
  definedAgents.set(agent.name, agent as Agent<unknown>);
  return agent;
}

/** The agent defined under `name`, which is how a stored conversation finds its agent again. */
export function definedAgent(name: string): Agent<unknown> | undefined {
  return definedAgents.get(name);
}
