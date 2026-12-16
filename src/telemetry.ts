import { logger } from "./config.js";
import { inspect } from "./messages.js";
import { currentScope } from "./vault.js";

/**
 * One telemetry event.
 *
 * Lifecycle: `agent.started`, `agent.stopped` (measurements: `systemTime`).
 *
 * Spans, each as `<name>.start`, `<name>.stop` and `<name>.exception`, with
 * `systemTime` on start and `duration` (milliseconds) on the other two:
 * - `agent.message` - one turn. Metadata: `agent`, `message`; stop adds
 *   `iterations`, `status`, `result`, `bindings`.
 * - `iteration` - one step of a turn. Metadata: `agent`, `iteration`; stop adds `action`.
 * - `llm.request` - one model request. Metadata: `agent`, `model`,
 *   `messageCount`, `iteration`; stop adds `object` or `error`, and `usage`.
 * - `sandbox.eval` - one evaluation. Metadata: `agent`, `code`; stop adds
 *   `success` and `result` or `error`.
 * - `mcp.call` - one `repl` or `help` call over MCP. Metadata: `agent`,
 *   `sessionId`, and `code` or `tool`; stop adds `success` and `error`.
 *
 * Single events: `eval_guard.denied` (`agent`, `guard`, `code`, `reason`),
 * `rate_limit.exceeded` (`agent`, `identity`, `policy`, `usage`, `violations`)
 * and `sandbox.tool_calls_overdue`, once per evaluation whose tool calls are
 * still running `sandboxTimeout` after it ended (measurements: `toolCalls`,
 * the count still running; metadata: `agent` and `running`, as
 * `{ "OrdersTool.track": 2 }`).
 *
 * `agent` is the agent's name. Every event fired inside an agent also carries
 * `agentId`, and `parentAgentId` for a sub-agent.
 */
export interface TelemetryEvent {
  name: string;
  measurements: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>>;
}

export type TelemetryHandler = (event: TelemetryEvent) => void;

export type TelemetryCategory = "agent" | "message" | "iteration" | "llm" | "sandbox" | "mcp";

export interface DefaultLoggerOptions {
  /** Default `"info"`. Failures are logged as warnings and exceptions as errors regardless. */
  level?: "info" | "warn" | "error";
  /** Default: every category. */
  events?: readonly TelemetryCategory[];
}

const handlers = new Set<TelemetryHandler>();

const CATEGORY_PREFIXES: Record<TelemetryCategory, string> = {
  agent: "agent.st",
  message: "agent.message.",
  iteration: "iteration.",
  llm: "llm.request.",
  sandbox: "sandbox.",
  mcp: "mcp.call.",
};

export const Telemetry = {
  /** Calls `handler` with every event. Returns the function that detaches it. */
  attach(handler: TelemetryHandler): () => void {
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  },

  /**
   * Logs events in a readable form. It logs the full code of every
   * evaluation and the first 80 characters of each message, so user data can
   * end up in your logs. Returns the function that detaches it.
   */
  attachDefaultLogger(options: DefaultLoggerOptions = {}): () => void {
    const level = options.level ?? "info";
    const prefixes = (
      options.events ?? (Object.keys(CATEGORY_PREFIXES) as TelemetryCategory[])
    ).map((category) => CATEGORY_PREFIXES[category]);
    return Telemetry.attach((event) => {
      if (prefixes.some((prefix) => event.name.startsWith(prefix))) logEvent(event, level);
    });
  },

  /** Emits one event, adding the ids of the agent the caller runs in. */
  emit(
    name: string,
    measurements: Readonly<Record<string, unknown>>,
    metadata: Readonly<Record<string, unknown>>,
  ): void {
    if (handlers.size === 0) return;
    const event = { name, measurements, metadata: withAgentIds(metadata) };
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        logger().error(`Telemetry handler failed on ${name}: ${inspect(error)}`);
      }
    }
  },

  /**
   * Wraps `work` in `.start` / `.stop` / `.exception` events. `work` returns
   * its result and the metadata to add to the stop event.
   */
  async span<Result>(
    name: string,
    metadata: Readonly<Record<string, unknown>>,
    work: () => Promise<[Result, Readonly<Record<string, unknown>>]>,
  ): Promise<Result> {
    const started = performance.now();
    Telemetry.emit(`${name}.start`, { systemTime: Date.now() }, metadata);
    try {
      const [result, extra] = await work();
      Telemetry.emit(
        `${name}.stop`,
        { duration: performance.now() - started },
        { ...metadata, ...extra },
      );
      return result;
    } catch (error) {
      Telemetry.emit(
        `${name}.exception`,
        { duration: performance.now() - started },
        { ...metadata, error },
      );
      throw error;
    }
  },
};

function withAgentIds(metadata: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const agent = currentScope().agent;
  if (!agent) return { ...metadata };
  return {
    agentId: agent.agentId,
    ...(agent.parentAgentId === undefined ? {} : { parentAgentId: agent.parentAgentId }),
    ...metadata,
  };
}

type Level = "info" | "warn" | "error";

function logEvent(event: TelemetryEvent, level: Level): void {
  const line = eventLine(event);
  if (!line) {
    logger().warn(`Telemetry: unhandled event ${event.name}`);
    return;
  }
  const { metadata } = event;
  const marker = metadata.parentAgentId === undefined ? "| " : "|>";
  const id = typeof metadata.agentId === "string" ? ` ${metadata.agentId.slice(0, 8)}` : "";
  logger()[line.level ?? level](`${marker}${id} ${line.text}`);
}

// The text of an event's log line, and the level it is logged at when the
// event itself decides: a failure is a warning, an exception an error.
function eventLine(event: TelemetryEvent): { text: string; level?: Level } | undefined {
  const { name, metadata, measurements } = event;
  const agent = String(metadata.agent ?? "");
  const took =
    typeof measurements.duration === "number" ? ` ${Math.round(measurements.duration)}ms` : "";
  const failed = (label: string) => ({
    text: `${label} ${inspect(metadata.error)}${took}`,
    level: "error" as const,
  });
  const outcome = (label: string) =>
    metadata.success
      ? { text: `${label} ok${took}` }
      : { text: `${label} error${took}\n      ${String(metadata.error)}`, level: "warn" as const };

  switch (name) {
    case "agent.started":
      return { text: `agent:started ${agent}` };
    case "agent.stopped":
      return { text: `agent:stopped ${agent}` };
    case "agent.message.start": {
      const message =
        typeof metadata.message === "string" ? metadata.message : inspect(metadata.message);
      return { text: `message:start ${agent} ${JSON.stringify(message.slice(0, 80))}` };
    }
    case "agent.message.stop":
      return { text: `message:stop ${agent} iterations=${String(metadata.iterations)}${took}` };
    case "agent.message.exception":
      return failed(`message:exception ${agent}`);
    case "iteration.start":
      return { text: `  iteration:start ${agent} #${String(metadata.iteration)}` };
    case "iteration.stop":
      return {
        text: `  iteration:stop ${agent} #${String(metadata.iteration)} action=${String(metadata.action)}${took}`,
      };
    case "iteration.exception":
      return failed(`  iteration:exception ${agent} #${String(metadata.iteration)}`);
    case "llm.request.start":
      return {
        text: `    llm:start ${modelName(metadata.model)} messages=${String(metadata.messageCount)}`,
      };
    case "llm.request.stop":
      return { text: `    llm:stop ${modelName(metadata.model)}${took}` };
    case "llm.request.exception":
      return failed(`    llm:exception ${modelName(metadata.model)}`);
    case "sandbox.eval.start":
      return { text: `    eval:start\n${indent(String(metadata.code))}` };
    case "sandbox.eval.stop":
      return outcome("    eval:stop");
    case "sandbox.eval.exception":
      return failed("    eval:exception");
    case "sandbox.tool_calls_overdue": {
      const running = Object.entries((metadata.running ?? {}) as Record<string, number>)
        .map(([label, calls]) => `${label}=${calls}`)
        .join(" ");
      return { text: `    eval:tool_calls_overdue ${agent} ${running}`, level: "warn" };
    }
    case "mcp.call.start":
      return "code" in metadata
        ? { text: `mcp:call:start ${agent}\n${indent(String(metadata.code))}` }
        : { text: `mcp:call:start ${agent} help ${String(metadata.tool ?? "(every tool)")}` };
    case "mcp.call.stop":
      return outcome(`mcp:call:stop ${agent}`);
    case "mcp.call.exception":
      return failed(`mcp:call:exception ${agent}`);
    default:
      return undefined;
  }
}

function modelName(model: unknown): string {
  if (typeof model === "string") return model;
  if (typeof model === "object" && model !== null && "modelId" in model)
    return String(model.modelId);
  return "custom model";
}

function indent(code: string): string {
  return code
    .split("\n")
    .map((line) => `      ${line}`)
    .join("\n");
}
