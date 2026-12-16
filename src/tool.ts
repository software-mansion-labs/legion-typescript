import type { Sandbox, SandboxReference } from "./sandbox/sandbox.js";
import { type CallSite, captureCallSite, toolSource } from "./tool-source.js";

export type ToolFunctions = Readonly<Record<string, (...parameters: never[]) => unknown>>;

export interface ToolDefinition<Functions extends ToolFunctions> {
  /**
   * The global generated code calls the tool by, as in `OrdersTool.track(id)`.
   * A JavaScript identifier, unique among an agent's tools.
   */
  name: string;
  /**
   * Everything generated code can call. Each function's result can reach the
   * model, so keep a tool a small facade that returns plain data, and
   * authorize every call inside it: the code picks the arguments.
   *
   * Functions run on the host's event loop. A synchronous one that blocks
   * stalls the whole process. An evaluation's timeout stops no call, sync or
   * async, and the call holds the evaluation's slot until it returns. So make
   * anything slow `async` and pass `Vault.signal()` on to what it awaits; the
   * signal aborts when the evaluation ends.
   */
  functions: Functions;
  /**
   * One sentence that stands for the tool where tools are listed by name
   * (`toolDocs: "on_demand"`, and always over MCP). Defaults to the first
   * sentence of `description`, else the name.
   */
  summary?: string;
  /**
   * What the model reads about the tool instead of its source: a text, or a
   * function of the sandbox for tools whose usage depends on the language.
   */
  description?: string | ((sandbox: Sandbox) => string);
  /** `false` leaves the tool out when the agent is served over MCP, where an outside caller writes the code. Default `true`. */
  mcp?: boolean;
  /** Host objects generated code may pass to this tool by name, such as sub-agents. */
  references?: readonly SandboxReference[];
}

export interface ToolDescription {
  text: string;
  /** Markdown fence tag when the text is source code, `""` when it is prose. */
  language: string;
}

/**
 * Something an agent can use from the code it writes. Create one with
 * `defineTool`.
 *
 * The model learns a tool by reading it: unless a `description` is given,
 * the agent is shown the source of the file that defines the tool, so there
 * is no schema to keep in sync.
 */
export class Tool<Functions extends ToolFunctions = ToolFunctions> {
  readonly name: string;
  readonly functions: Functions;
  readonly mcp: boolean;
  readonly references: readonly SandboxReference[];

  readonly #summary: string | undefined;
  readonly #description: string | ((sandbox: Sandbox) => string) | undefined;
  readonly #definedAt: CallSite | undefined;
  #source: ToolDescription | undefined;

  /** Use `defineTool`. */
  constructor(definition: ToolDefinition<Functions>, definedAt: CallSite | undefined) {
    checkGlobalName("a tool's", definition.name);
    for (const [key, value] of Object.entries(definition.functions)) {
      if (typeof value !== "function") {
        throw new TypeError(`${definition.name}.${key} must be a function, got: ${typeof value}`);
      }
    }

    this.name = definition.name;
    this.functions = definition.functions;
    this.mcp = definition.mcp ?? true;
    this.references = definition.references ?? [];
    this.#summary = definition.summary;
    this.#description = definition.description;
    this.#definedAt = definedAt;
  }

  get summary(): string {
    if (this.#summary) return this.#summary;
    const description = typeof this.#description === "string" ? this.#description : undefined;
    return (description && firstSentence(description)) || this.name;
  }

  /** What the model reads to learn the tool. */
  describe(sandbox: Sandbox): ToolDescription {
    if (typeof this.#description === "function") {
      return { text: this.#description(sandbox).trim(), language: "" };
    }
    if (typeof this.#description === "string") {
      return { text: this.#description.trim(), language: "" };
    }
    this.#source ??= toolSource(this.name, this.functions, this.#definedAt);
    return this.#source;
  }

  /** In a tool result or argument, a tool stands for itself by name. */
  toJSON(): { __ref: string } {
    return { __ref: this.name };
  }
}

/**
 * Wraps functions of your application as a tool.
 *
 *     export const OrdersTool = defineTool({
 *       name: "OrdersTool",
 *       functions: {
 *         // The signed-in customer's orders, newest first
 *         myOrders: () => listOrders(Vault.fetch("currentUser")),
 *       },
 *     });
 */
export function defineTool<Functions extends ToolFunctions>(
  definition: ToolDefinition<Functions>,
): Tool<Functions> {
  return new Tool(definition, captureCallSite(defineTool));
}

export function firstSentence(text: string): string | undefined {
  const paragraph = text.trim().split("\n\n", 1)[0] ?? "";
  const sentence = paragraph
    .replaceAll("\n", " ")
    .split(/(?<=[.!?])\s/, 1)[0]
    ?.trim();
  return sentence || undefined;
}

/**
 * Throws unless `name` can be a global of the sandbox's code: a JavaScript
 * identifier that no keyword or built-in global already owns, the ones the
 * global object inherits included, since the code reaches tools and agents
 * through globals of their names.
 */
export function checkGlobalName(owner: string, name: string): void {
  if (typeof name !== "string" || !/^[A-Za-z_$][\w$]*$/.test(name) || RESERVED_WORDS.has(name)) {
    throw new TypeError(
      `${owner} name must be a JavaScript identifier, got: ${JSON.stringify(name)}`,
    );
  }
  if (BUILT_IN_GLOBALS.has(name) || name in Object.prototype) {
    throw new TypeError(
      `${owner} name ${name} is a built-in global of JavaScript, which code could no longer reach; pick another`,
    );
  }
}

const RESERVED_WORDS = new Set(
  (
    "await break case catch class const continue debugger default delete do else enum export extends " +
    "false finally for function if import in instanceof let new null return static super switch this " +
    "throw true try typeof var void while with yield globalThis undefined NaN Infinity eval arguments"
  ).split(" "),
);

// The guest's own globals: the language's, the engine's, and the ones the
// sandbox stubs out.
const BUILT_IN_GLOBALS = new Set(
  (
    "AggregateError Array ArrayBuffer AsyncDisposableStack Atomics BigInt BigInt64Array " +
    "BigUint64Array Boolean DOMException DataView Date DisposableStack Error EvalError " +
    "FinalizationRegistry Float16Array Float32Array Float64Array Function Int8Array Int16Array " +
    "Int32Array InternalError Iterator JSON Map Math Number Object Promise Proxy RangeError " +
    "ReferenceError Reflect RegExp Set SharedArrayBuffer String SuppressedError Symbol SyntaxError " +
    "TypeError Uint8Array Uint8ClampedArray Uint16Array Uint32Array URIError WeakMap WeakRef " +
    "WeakSet atob btoa decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape " +
    "isFinite isNaN parseFloat parseInt performance console require fetch setTimeout setInterval " +
    "setImmediate queueMicrotask"
  ).split(" "),
);
