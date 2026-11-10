import type { RunningAgent } from "./running-agent.js";

// The live agents of this process by id. An id belongs to at most one of
// them: claiming is synchronous, so two starts under one id cannot both win.
const liveAgents = new Map<string, RunningAgent<unknown>>();

/** Claims `agentId` for `agent`. Returns the agent that already owns it, if one does. */
export function claim(
  agentId: string,
  agent: RunningAgent<unknown>,
): RunningAgent<unknown> | undefined {
  const owner = liveAgents.get(agentId);
  if (owner) return owner;
  liveAgents.set(agentId, agent);
  return undefined;
}

export function release(agentId: string, agent: RunningAgent<unknown>): void {
  if (liveAgents.get(agentId) === agent) liveAgents.delete(agentId);
}

export function liveAgent(agentId: string): RunningAgent<unknown> | undefined {
  return liveAgents.get(agentId);
}

export function isRunning(agentId: string): boolean {
  return liveAgents.has(agentId);
}
