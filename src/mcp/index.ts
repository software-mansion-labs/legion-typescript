import { randomUUID } from "node:crypto";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Agent } from "../agent.js";
import { lookup, start } from "../api.js";
import { currentConfiguration, logger, resolveConfig } from "../config.js";
import { asPrincipal } from "../evaluation-slots.js";
import { toolHelp, toolIndex } from "../help.js";
import { systemPrompt } from "../prompt.js";
import {
  AgentAlreadyStartedError,
  AgentMismatchError,
  ClaimedElsewhereError,
  RateLimitedError,
  type RunningAgent,
  type StartOptions,
} from "../running-agent.js";
import { javascriptSandbox } from "../sandbox/javascript.js";
import { Telemetry } from "../telemetry.js";
import type { Tool } from "../tool.js";

/** Who a token belongs to, as the code that checked it reports. */
export interface AuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number;
  extra?: Record<string, unknown>;
}

/** What is known about the caller of one `repl` or `help` call. */
export interface McpCall {
  /** The MCP session the call belongs to. A session belongs to whoever presents its id. */
  sessionId: string | undefined;
  /** What `authenticate` returned for the request, or what a middleware left on `request.auth`. */
  auth: AuthInfo | undefined;
  /** The request's headers, lowercased. Empty over stdio. */
  headers: Readonly<Record<string, string | string[] | undefined>>;
}

/**
 * The options the agent of a call is started with, `agentId` above all. The
 * vault is never a start option - the agent would keep the first caller's
 * for good - so it is put in the agent for one call and taken out after it.
 */
export type McpSession = Omit<StartOptions, "signal">;

export interface McpServerOptions {
  /** The agent to expose. It must run the built-in sandbox. */
  agent: Agent<unknown>;
  /** MCP `serverInfo`, shown by hosts. */
  name: string;
  version: string;
  /**
   * Decides which agent a call belongs to. Runs for every call. With an
   * `agentId`, the call runs in that agent, started on demand and found
   * again on every later call, whatever MCP session it comes from; it needs
   * a store. Derive a stable id from `call.auth`, never from the session id,
   * and throw to refuse a call whose auth names nobody.
   *
   * The default, `{}`, gives every MCP session an anonymous agent of its
   * own, started on its first call and stopped with the session.
   */
  session?: (call: McpCall) => McpSession | Promise<McpSession>;
  /**
   * Checks an HTTP request before it reaches the server and returns who is
   * calling, or `undefined` to answer 401. Without it - and without a
   * middleware that sets `request.auth` - anyone who reaches the endpoint
   * can run code in the sandbox.
   */
  authenticate?: (request: IncomingMessage) => AuthInfo | undefined | Promise<AuthInfo | undefined>;
  /**
   * Origins a browser may call from, scheme and port included, or `"any"`.
   * Requests without an `Origin`, as CLI and desktop hosts send them, and
   * from localhost on any port are always served; any other origin is
   * answered with 403.
   */
  allowedOrigins?: readonly string[] | "any";
  /**
   * How many characters of the instructions and of the `repl` description
   * the hosts you target read; a longer one logs a warning when the server
   * is created. Default 2048, which is where Claude Code cuts. `Infinity`
   * skips the check.
   */
  instructionsBudget?: number;
  /** Replaces the generated server instructions. */
  instructions?: string;
  /**
   * Milliseconds one `repl` call may take, waiting for a busy agent
   * included. Default: the agent's `sandboxTimeout` plus thirty seconds.
   */
  requestTimeout?: number;
  /** Milliseconds without a request after which an HTTP session is closed. Default thirty minutes. */
  sessionIdleTimeout?: number;
  /**
   * HTTP sessions open at once, in all and per principal. An initialize
   * request past either is answered with 503. Defaults 100 and 20.
   *
   * Size `maxSessions` against the heap: a session's anonymous agent holds
   * up to about `evalHistory` x `maxMessageLength` characters of messages
   * plus `maxBindingsBytes` of variables. With the MCP defaults, 40 x 40,000
   * characters and 1 MB, that is about 2.7 MB a session, 270 MB for 100.
   */
  maxSessions?: number;
  maxSessionsPerPrincipal?: number;
  /**
   * Who a request comes from, for `maxSessionsPerPrincipal` and the
   * process's `maxEvaluationsPerPrincipal`. A session belongs to the
   * principal that opened it: a request from another one is answered as if
   * the session did not exist. Default: the token that `authenticate` or a
   * middleware reported, and no principal without one.
   */
  principal?: (auth: AuthInfo | undefined) => string | undefined;
}

const DEFAULT_BUDGET = 2048;
const THIRTY_MINUTES = 30 * 60_000;
const MAX_SESSIONS = 100;
const MAX_SESSIONS_PER_PRINCIPAL = 20;
// The host's model keeps its own history and writes every step, so an MCP
// agent keeps less than a chat one, unless its settings say otherwise.
const EVAL_HISTORY = 40;
const MAX_BINDINGS_BYTES = 1_000_000;
// What a call waits on besides the sandbox: rate limiter, eval guard, store save.
const REQUEST_SLACK = 30_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UNINITIALIZED =
  "Session is not initialized: send notifications/initialized before calling tools.";

/**
 * Serves an agent to MCP hosts as a server with two tools, `repl` and
 * `help`. Create one with `createMcpServer`.
 *
 * A host brings its own model. That model reads the server instructions -
 * the agent's description and its tools, each by name and one-line summary -
 * reads a tool in full with `help`, then writes code that `repl` runs with
 * `RunningAgent.eval`. The agent makes no model request of its own, so the
 * application needs no API key.
 *
 * Every `repl` call runs in a regular agent, so whatever makes an agent
 * persist, be rate limited or hand context to its tools works the same for a
 * session. A tool defined with `mcp: false` is left out: the instructions
 * and `help` do not list it and `repl` code cannot call it. A session's
 * agent keeps the last 40 messages of its conversation, and 1 MB of
 * variables unless `maxBindingsBytes` is set for it.
 */
export class McpServer {
  /** The server instructions hosts read. */
  readonly instructions: string;
  /** The description of the `repl` tool. */
  readonly replDescription: string;
  /** Milliseconds one `repl` call may take. */
  readonly requestTimeout: number;

  readonly #options: McpServerOptions;
  readonly #agent: Agent<unknown>;
  readonly #excluded: readonly Tool[];
  readonly #sessions = new Map<string, HttpSession>();
  readonly #anonymous = new Map<string, RunningAgent>();
  readonly #anonymousStarts = new Map<string, Promise<RunningAgent | string>>();
  // Principals of the initialize requests under way, whose sessions are not
  // in #sessions yet.
  readonly #opening: (string | undefined)[] = [];
  readonly #connections = new Set<Server>();
  #warnedOpen = false;

  /** Use `createMcpServer`. */
  constructor(options: McpServerOptions) {
    const agent = options.agent;
    const config = resolveConfig(agent.config);
    if (config.sandbox !== undefined && config.sandbox !== javascriptSandbox) {
      throw new TypeError(
        `an MCP server serves agents on the built-in sandbox only; ${agent.name} runs ${config.sandbox.language}`,
      );
    }

    this.#options = options;
    this.#agent = agent;
    this.#excluded = agent.tools.filter((tool) => !tool.mcp);

    this.instructions =
      options.instructions ??
      systemPrompt(agent, config, javascriptSandbox, {
        mode: "mcp",
        excludedTools: this.#excluded,
      });

    const { language, constraints } = javascriptSandbox;
    this.replDescription =
      `Run ${language} code in this server's sandbox and see its result. Call the tools the ` +
      `server instructions list as \`await Name.function(...)\`. ${
        config.bindingScope === "iteration"
          ? "Variables do not persist between calls."
          : "Global variables you assign persist across calls."
      }\n\n${language} rules:\n${constraints.trimEnd()}\n`;

    if (options.requestTimeout !== undefined) {
      this.requestTimeout = options.requestTimeout;
    } else if (Number.isFinite(config.sandboxTimeout)) {
      this.requestTimeout = config.sandboxTimeout + REQUEST_SLACK;
    } else {
      throw new TypeError(
        `${agent.name} has no sandbox timeout, so no request timeout can be derived from it; pass requestTimeout`,
      );
    }

    const budget = options.instructionsBudget ?? DEFAULT_BUDGET;
    this.#checkSize(
      "server instructions are",
      this.instructions,
      budget,
      "Shorten the agent's description, pass shorter `instructions`, or pass ",
    );
    this.#checkSize("repl tool description is", this.replDescription, budget, "Pass ");
  }

  /**
   * Serves one MCP session over `transport`, such as the SDK's
   * `StdioServerTransport`. Over stdio, stdout carries the protocol, so keep
   * logs off it.
   */
  async connect(transport: Transport): Promise<void> {
    const fallbackId = randomUUID();
    await this.#connection(() => transport.sessionId ?? fallbackId).connect(transport);
  }

  /**
   * Handles one Streamable HTTP request. Mount it on the path of your
   * choice in any Node HTTP server or framework; pass the parsed body when a
   * body parser ran before it.
   */
  handleRequest = async (
    request: IncomingMessage & { auth?: AuthInfo },
    response: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> => {
    const origin = request.headers.origin;
    if (origin !== undefined && !this.#allowedOrigin(origin)) {
      return respond(response, 403, `Origin ${origin} is not allowed; list it in allowedOrigins`);
    }

    if (this.#options.authenticate) {
      const auth = await this.#options.authenticate(request);
      if (!auth) return respond(response, 401, "Unauthorized");
      request.auth = auth;
    } else if (!request.auth && !this.#warnedOpen) {
      this.#warnedOpen = true;
      logger().warn(
        `The MCP server ${this.#options.name} serves HTTP without authentication, so anyone who ` +
          "reaches it can call `repl`; pass `authenticate` before exposing it beyond localhost",
      );
    }

    const principal = (this.#options.principal ?? defaultPrincipal)(request.auth);
    const header = request.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;
    let session = sessionId === undefined ? undefined : this.#sessions.get(sessionId);
    if (session && session.principal !== principal) session = undefined;

    if (session) {
      session.touch();
      return session.transport.handleRequest(request, response, parsedBody);
    }

    const body = parsedBody ?? (request.method === "POST" ? await readJson(request) : undefined);
    if (sessionId !== undefined) return respondRpc(response, 404, -32001, "Session not found");
    if (!isInitializeRequest(body)) {
      return respondRpc(
        response,
        400,
        -32000,
        "Bad Request: no session id, and not an initialize request",
      );
    }
    const full = this.#sessionsFull(principal);
    if (full) return respondRpc(response, 503, -32000, full);

    this.#opening.push(principal);
    try {
      session = await this.#openSession(principal);
      session.touch();
      await session.transport.handleRequest(request, response, body);
      // The transport refused the initialize, so no session was opened.
      if (session.transport.sessionId === undefined) session.close();
    } finally {
      this.#opening.splice(this.#opening.indexOf(principal), 1);
    }
  };

  /**
   * Starts an HTTP server that serves this MCP server at `/mcp`. A
   * convenience for an application without an HTTP server of its own.
   */
  listen(port: number, host = "127.0.0.1"): Promise<HttpServer> {
    const server = createServer((request, response) => {
      if (new URL(request.url ?? "/", "http://localhost").pathname !== "/mcp") {
        return respond(response, 404, "Not found");
      }
      this.handleRequest(request, response).catch((error: unknown) => {
        logger().error(`The MCP server ${this.#options.name} failed a request: ${String(error)}`);
        if (!response.headersSent) respond(response, 500, "Internal server error");
      });
    });
    server.on("close", () => void this.close());
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve(server));
    });
  }

  /** Closes every session and stops their anonymous agents. Named agents run on until idle. */
  async close(): Promise<void> {
    for (const session of this.#sessions.values()) session.close();
    await Promise.all(
      [...this.#connections].map((connection) => connection.close().catch(() => {})),
    );
    for (const agent of this.#anonymous.values()) agent.kill();
    this.#anonymous.clear();
  }

  #sessionsFull(principal: string | undefined): string | undefined {
    const all = this.#sessions.size + this.#opening.length;
    if (all >= (this.#options.maxSessions ?? MAX_SESSIONS)) {
      return "The server has as many sessions open as it may; try again later";
    }
    if (principal === undefined) return undefined;
    let own = this.#opening.filter((opening) => opening === principal).length;
    for (const session of this.#sessions.values()) if (session.principal === principal) own++;
    if (own >= (this.#options.maxSessionsPerPrincipal ?? MAX_SESSIONS_PER_PRINCIPAL)) {
      return "You have as many sessions open as you may; close one, or try again later";
    }
    return undefined;
  }

  async #openSession(principal: string | undefined): Promise<HttpSession> {
    const idleTimeout = this.#options.sessionIdleTimeout ?? THIRTY_MINUTES;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sessionId) => {
        this.#sessions.set(sessionId, session);
      },
    });
    const session: HttpSession = {
      transport,
      principal,
      touch: () => {
        clearTimeout(timer);
        if (Number.isFinite(idleTimeout)) {
          timer = setTimeout(() => session.close(), idleTimeout);
          timer.unref();
        }
      },
      close: () => void transport.close().catch(() => {}),
    };

    const connection = this.#connection(
      () => transport.sessionId,
      () => {
        clearTimeout(timer);
        if (transport.sessionId !== undefined) this.#sessions.delete(transport.sessionId);
      },
    );
    await connection.connect(transport);
    return session;
  }

  #connection(sessionId: () => string | undefined, closed: () => void = () => {}): Server {
    const connection = new Server(
      { name: this.#options.name, version: this.#options.version },
      { capabilities: { tools: {} }, instructions: this.instructions },
    );
    let initialized = false;
    let open = true;
    connection.oninitialized = () => {
      initialized = true;
    };
    this.#connections.add(connection);
    // The session owns its anonymous agent: it stops with the session,
    // mid-call or not.
    connection.onclose = () => {
      open = false;
      this.#connections.delete(connection);
      const id = sessionId() ?? "";
      this.#anonymous.get(id)?.kill();
      this.#anonymous.delete(id);
      closed();
    };

    connection.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "repl",
          description: this.replDescription,
          inputSchema: {
            type: "object",
            properties: { code: { type: "string", description: "Code to execute in the sandbox" } },
            required: ["code"],
          },
        },
        {
          name: "help",
          description:
            "Full reference for one of this server's tools: its functions, arguments and return shapes. " +
            "Call it with `tool` set to a name from the server instructions; with no `tool` it lists every " +
            "tool with a one-line summary. Inside `repl`, `await Help.help(Name)` and `await Help.help()` " +
            "return the same text as a string you can search or slice in code; prefer that when you are " +
            "already writing code.",
          inputSchema: {
            type: "object",
            properties: {
              tool: {
                type: "string",
                description:
                  "Tool name as listed in the server instructions; omit to list all tools",
              },
            },
          },
        },
      ],
    }));

    connection.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (!initialized) return toolError(UNINITIALIZED);
      const call: McpCall = {
        sessionId: sessionId(),
        auth: extra.authInfo as AuthInfo | undefined,
        headers: (extra.requestInfo?.headers ?? {}) as McpCall["headers"],
      };
      const parameters = request.params.arguments ?? {};

      if (request.params.name === "help") {
        return this.#help(call, typeof parameters.tool === "string" ? parameters.tool : undefined);
      }
      if (request.params.name === "repl") {
        if (typeof parameters.code !== "string")
          return toolError("repl takes the code to run as `code`");
        return this.#repl(call, parameters.code, extra.signal, () => open);
      }
      return toolError(`Unknown tool: ${request.params.name}`);
    });

    return connection;
  }

  // Answered from the agent's tool docs, not by the agent: a lookup is no
  // step of the conversation and no evaluation to rate limit.
  async #help(call: McpCall, tool: string | undefined): Promise<CallToolResult> {
    const session = await this.#session(call);
    const agentId =
      session.agentId ??
      (call.sessionId === undefined ? undefined : this.#anonymous.get(call.sessionId)?.id);

    return Telemetry.span(
      "mcp.call",
      { agent: this.#agent.name, agentId, sessionId: call.sessionId, tool: tool ?? null },
      async () => {
        const text =
          tool === undefined
            ? toolIndex(this.#agent, this.#excluded)
            : toolHelp(this.#agent, javascriptSandbox, tool, this.#excluded);
        return [toolText(text), { success: true }];
      },
    );
  }

  // The host's code, run as one step of the session's agent. The agent owns
  // the variables, saves the step and enforces the rate limit.
  async #repl(
    call: McpCall,
    code: string,
    signal: AbortSignal,
    isOpen: () => boolean,
  ): Promise<CallToolResult> {
    const { vault, ...startOptions } = await this.#session(call);
    if (startOptions.sandbox !== undefined && startOptions.sandbox !== javascriptSandbox) {
      return toolError(
        `an MCP server serves agents on the built-in sandbox only; this session names ${startOptions.sandbox.language}`,
      );
    }

    const resolved = await this.#resolveAgent(call, startOptions, isOpen);
    if (typeof resolved === "string") return toolError(resolved);

    return Telemetry.span(
      "mcp.call",
      { agent: this.#agent.name, agentId: resolved.id, sessionId: call.sessionId, code },
      async () => {
        let error: string;
        const principal = (this.#options.principal ?? defaultPrincipal)(call.auth);
        try {
          const result = await asPrincipal(principal, () =>
            resolved.eval(code, {
              vault,
              requireAgent: this.#agent,
              requireSandbox: javascriptSandbox,
              excludeTools: this.#excluded,
              timeout: this.requestTimeout,
              signal,
            }),
          );
          if (result.status === "ok") return [toolText(result.text), { success: true }];
          error = result.status === "error" ? result.text : rateLimited(result.violations);
        } catch (failure) {
          if (!isTimeout(failure)) throw failure;
          error =
            `The call timed out after ${this.requestTimeout} ms and was stopped. ` +
            "What its tool calls already did stands, so check before running it again.";
        }
        return [toolError(error), { success: false, error }];
      },
    );
  }

  async #session(call: McpCall): Promise<McpSession> {
    return (await this.#options.session?.(call)) ?? {};
  }

  async #resolveAgent(
    call: McpCall,
    options: Omit<McpSession, "vault">,
    isOpen: () => boolean,
  ): Promise<RunningAgent | string> {
    if (options.agentId !== undefined) {
      const existing = lookup(options.agentId);
      return existing?.running ? existing : this.#startAgent(options);
    }

    const sessionKey = call.sessionId ?? "";
    const existing = this.#anonymous.get(sessionKey);
    if (existing?.running) return existing;
    // Concurrent first calls of a session wait for one agent.
    let starting = this.#anonymousStarts.get(sessionKey);
    if (!starting) {
      starting = this.#startAgent(options)
        .then((agent) => {
          if (typeof agent === "string") return agent;
          if (!isOpen()) {
            agent.kill();
            return "The session closed.";
          }
          this.#anonymous.set(sessionKey, agent);
          void agent.stopped.then(() => {
            if (this.#anonymous.get(sessionKey) === agent) this.#anonymous.delete(sessionKey);
          });
          return agent;
        })
        .finally(() => this.#anonymousStarts.delete(sessionKey));
      this.#anonymousStarts.set(sessionKey, starting);
    }
    return starting;
  }

  async #startAgent(options: Omit<McpSession, "vault">): Promise<RunningAgent | string> {
    try {
      return await start(this.#agent, {
        idleTimeout: THIRTY_MINUTES,
        maxBindingsBytes:
          this.#agent.config.maxBindingsBytes ??
          currentConfiguration().maxBindingsBytes ??
          MAX_BINDINGS_BYTES,
        evalHistory: EVAL_HISTORY,
        ...options,
      });
    } catch (error) {
      if (error instanceof AgentAlreadyStartedError) return error.agent;
      if (error instanceof RateLimitedError) return rateLimited(error.violations);
      if (error instanceof AgentMismatchError) {
        return `This session's agent id holds a conversation of ${error.stored}, not ${this.#agent.name}`;
      }
      if (error instanceof ClaimedElsewhereError) {
        return "Another process is running a turn of this session's conversation, so its agent could not start here; send the call again once that turn is over.";
      }
      throw error;
    }
  }

  #allowedOrigin(origin: string): boolean {
    const allowed = this.#options.allowedOrigins ?? [];
    if (allowed === "any" || allowed.includes(origin)) return true;
    try {
      return LOCAL_HOSTS.has(new URL(origin).hostname);
    } catch {
      return false;
    }
  }

  // Logged once, when the server is created, so an oversize prompt is a
  // boot-time warning and not a silently confused host.
  #checkSize(what: string, text: string, budget: number, advice: string): void {
    if (!Number.isFinite(budget) || text.length <= budget) return;

    const lastWords = text.slice(0, budget).split(/\s+/).filter(Boolean).slice(-6).join(" ");
    const lostSections = [...text.slice(budget).matchAll(/^#+ (.+)$/gm)].map((match) => match[1]);
    logger().warn(
      `The MCP server ${this.#options.name}: ${what} ${text.length} characters, and hosts that cap them ` +
        `at ${budget} (Claude Code does) stop reading after "...${lastWords}".` +
        (lostSections.length > 0 ? ` That drops the sections: ${lostSections.join(", ")}.` : "") +
        ` ${advice}instructionsBudget (a number, or Infinity to skip this check).`,
    );
  }
}

interface HttpSession {
  transport: StreamableHTTPServerTransport;
  principal: string | undefined;
  touch(): void;
  close(): void;
}

/**
 * Exposes an agent to MCP hosts.
 *
 *     const mcp = createMcpServer({ agent: SupportAgent, name: "my_app", version: "1.0.0" });
 *     await mcp.listen(4000); // http://localhost:4000/mcp
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  return new McpServer(options);
}

function defaultPrincipal(auth: AuthInfo | undefined): string | undefined {
  return auth?.token;
}

function toolText(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

function toolError(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function rateLimited(violations: readonly string[]): string {
  return `Rate limit exceeded (${violations.join(", ")}). Try again later.`;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function respond(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain" }).end(text);
}

function respondRpc(response: ServerResponse, status: number, code: number, message: string): void {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}
