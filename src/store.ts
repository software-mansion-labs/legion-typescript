import type { Message } from "./messages.js";

export type AgentStatus = "idle" | "running";
export type PersistenceFrequency = "turn" | "step";

/** Where a turn stopped, saved with a step checkpoint so it can be finished later. */
export interface ExecutorState {
  /** `"awaiting_llm"`: the next step is a model request. `"completing"`: the turn has its answer. */
  phase: "awaiting_llm" | "completing";
  iteration: number;
  retries: number;
}

export interface ConversationState {
  /** The conversation without the system prompt, which is generated on every start. */
  messages: Message[];
  /** The sandbox's variables. */
  bindings: unknown;
  /** Under `bindingScope: "turn"`, the variables an interrupted turn goes back to when it ends. */
  baseBindings?: unknown;
  /** `null` for an ordinary snapshot, a checkpoint when a turn was under way. */
  executorState: ExecutorState | null;
}

/**
 * One entry per model request, in order: the usage the provider reported,
 * when the response arrived, the position in the stored messages of the
 * assistant message it produced (`null` when it produced none, or when the
 * conversation no longer holds it), and
 * `evals: 1` when its action ran code. An `eval` call records an entry with
 * no token counts.
 */
export interface UsageEntry {
  at: number;
  messageIndex: number | null;
  evals?: 1;
  totalTokens?: number;
  [key: string]: unknown;
}

/**
 * What a store saves and returns. A payload is a partial update: only
 * `agentId` is required, and a store must keep the value it has for every
 * field that is `undefined`.
 */
export interface StorePayload {
  agentId: string;
  /** Name of the agent definition the conversation belongs to. */
  agent?: string;
  parentAgentId?: string;
  status?: AgentStatus;
  startedAt?: Date;
  conversationState?: ConversationState;
  usage?: UsageEntry[];
  /** Written by a rate limiter that shares the store. */
  rateLimitMetadata?: Record<string, unknown>;
}

/**
 * Persists agent conversations. Legion decides when to save; a store decides
 * where.
 *
 * By default a conversation is saved after the user's message is appended
 * and again when the turn completes, before the caller gets its answer - so
 * an answer is a commit receipt. A store whose `persistenceFrequency` is
 * `"step"` is also saved after every evaluation result and recoverable
 * error, with the state needed to finish the turn after a crash.
 *
 * A store several processes share may also claim ids across them, with
 * `claim` and `release`. Legion then holds a claim on an agent's id for every
 * turn of its model and while a start reads and saves the row, so a turn
 * that would overlap one another process runs fails with
 * `ClaimedElsewhereError`, and recovery skips every turn a live process is
 * running. Without them, turns and recovery are kept apart within one
 * process only.
 */
export interface Store {
  /** The conversation saved under `agentId`, or `undefined`. */
  get(agentId: string): Promise<StorePayload | undefined>;
  /** The newest `limit` conversations, most recently saved first. */
  list(limit: number): Promise<StorePayload[]>;
  /** Saves a partial update. Throws when it cannot. */
  save(payload: StorePayload): Promise<void>;
  /**
   * Claims `agentId` for this process and resolves whether it got it:
   * `false` while another process holds it. An id claimed twice in one
   * process stays claimed until its second `release`.
   */
  claim?(agentId: string): Promise<boolean>;
  /** Gives up one claim on `agentId` that `claim` took. */
  release?(agentId: string): Promise<void>;
  /** Default `"turn"`. */
  readonly persistenceFrequency?: PersistenceFrequency;
}

export function persistenceFrequency(store: Store | undefined): PersistenceFrequency {
  const frequency = store?.persistenceFrequency ?? "turn";
  if (frequency !== "turn" && frequency !== "step") {
    throw new TypeError(
      `a store's persistenceFrequency must be "turn" or "step", got: ${String(frequency)}`,
    );
  }
  return frequency;
}
