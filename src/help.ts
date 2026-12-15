import type { Agent } from "./agent.js";
import type { Sandbox } from "./sandbox/sandbox.js";
import { defineTool, type Tool } from "./tool.js";
import { currentScope } from "./vault.js";

/**
 * In every agent's sandbox, added by Legion itself. Under
 * `toolDocs: "on_demand"` the system prompt names each tool with a one-line
 * summary and the model calls `Help.help(Name)` to read a tool before using
 * it; over MCP the server's `help` tool returns the same text without an
 * evaluation.
 */
export const HelpTool: Tool = defineTool({
  name: "Help",
  summary: "Lists the tools available to this agent and describes one of them in full.",
  description: `\
Help - lists the tools available to this agent and describes one of them in full.

- \`Help.help()\` - one line per tool: its name and what it does.
- \`Help.help(Name)\` - the full reference of a tool from that list: its functions, arguments and return shapes. Takes the tool itself or its name as a string. An unknown tool returns the list instead.`,
  functions: {
    help(tool?: unknown): string {
      const scope = currentScope().agent;
      if (!scope) throw new Error("Help.help runs only inside an agent");
      if (tool === undefined || tool === null) return toolIndex(scope.agent, scope.excludedTools);
      return toolHelp(scope.agent, scope.sandbox, referenceName(tool), scope.excludedTools);
    },
  },
});

function referenceName(tool: unknown): string {
  if (typeof tool === "string") return tool;
  if (typeof tool === "object" && tool !== null) {
    const named = tool as { name?: unknown; __ref?: unknown };
    if (typeof named.name === "string") return named.name;
    if (typeof named.__ref === "string") return named.__ref;
  }
  return String(tool);
}

/** The agent's tools as code can reach them: its own minus `excluded`, plus Help. */
export function sandboxTools(agent: Agent<unknown>, excluded: readonly Tool[] = []): Tool[] {
  return [...agent.tools.filter((tool) => !excluded.includes(tool)), HelpTool];
}

/** A tool's description as a section of a prompt. */
export function toolReference(tool: Tool, sandbox: Sandbox): string {
  const { text, language } = tool.describe(sandbox);
  return `### ${tool.name}\n\n\`\`\`\`${language}\n${text}\n\`\`\`\``;
}

/** One line per tool: its name and summary. */
export function toolIndex(agent: Agent<unknown>, excluded: readonly Tool[] = []): string {
  return sandboxTools(agent, excluded)
    .map((tool) => `- \`${tool.name}\` - ${tool.summary}`)
    .join("\n");
}

/** The reference of the tool called `name`, or the index when the agent has no such tool. */
export function toolHelp(
  agent: Agent<unknown>,
  sandbox: Sandbox,
  name: string,
  excluded: readonly Tool[] = [],
): string {
  const tool = sandboxTools(agent, excluded).find((candidate) => candidate.name === name);
  if (!tool) return `No tool named ${JSON.stringify(name)}. Tools:\n${toolIndex(agent, excluded)}`;
  return toolReference(tool, sandbox);
}
