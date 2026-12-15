import type { Agent } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { toolIndex, toolReference } from "./help.js";
import type { Sandbox } from "./sandbox/sandbox.js";
import type { Tool } from "./tool.js";

export interface PromptOptions {
  /** `"executor"` for in-app runs, where Legion calls the model; `"mcp"` for a host's model. */
  mode?: "executor" | "mcp";
  excludedTools?: readonly Tool[];
}

/**
 * The system prompt of `agent`.
 *
 * A hand-written `systemPrompt` is written for the executor's action loop,
 * so only the executor uses it; over MCP the instructions are always
 * generated.
 */
export function systemPrompt(
  agent: Agent<unknown>,
  config: Pick<AgentConfig, "bindingScope" | "toolDocs">,
  sandbox: Sandbox,
  options: PromptOptions = {},
): string {
  const mode = options.mode ?? "executor";
  if (mode === "executor" && agent.systemPrompt !== undefined) {
    return typeof agent.systemPrompt === "function" ? agent.systemPrompt() : agent.systemPrompt;
  }

  const excluded = options.excludedTools ?? [];
  // Over MCP the host caps the instructions, so tools are listed by summary
  // and read with `help`; the executor's prompt has room for them in full.
  const toolDocs = config.toolDocs ?? (mode === "mcp" ? "on_demand" : "inline");
  const short = mode === "mcp" && toolDocs === "on_demand";
  const { language } = sandbox;
  const plainText = agent.outputSchema.type === "string";
  const sections: string[] = [];

  sections.push(
    "## How you work",
    `You are an AI agent that solves tasks by ${
      mode === "mcp"
        ? `writing ${language} code and running it with the \`repl\` tool`
        : `writing and executing ${language} code`
    }. You have access to tools that you can call from your code.${
      short ? ` The \`repl\` tool description has the ${language} rules.` : ""
    }`,
  );

  if (mode === "executor") {
    sections.push(
      [
        "For each step, you respond with a JSON object containing:",
        `- \`action\`: what to do - ${agent.actionTypes.map((type) => `\`"${type}"\``).join(", ")}`,
        `- \`code\`: ${language} code to execute (for \`eval_*\` actions)`,
        `- \`result\`: ${
          plainText
            ? "your final answer - plain text shown to the user, no JSON wrapping"
            : "structured result"
        } (for \`"return"\` action)`,
      ].join("\n"),
    );
  }

  if (!short) {
    sections.push(
      `**Prefer writing code to accomplish your task.** Use the available tools by calling their functions in your code. ${
        toolDocs === "on_demand"
          ? "Read a tool's reference with `Help.help(Name)` before you use it; the tools are listed below."
          : "Examine the tool source code below to understand what functions are available and how to use them."
      }`,
    );
  }

  if (mode === "executor") {
    sections.push(
      "**Finishing actions end your run.** After `return`, `done`, or `eval_and_complete`, nothing executes until the user sends a new message, and the returned result is a final answer - not a chat message the user is expected to reply to. Never finish just to announce what you are about to do; do it now with `eval_and_continue`. If you need input from the user mid-task, ask through a human-input tool (such as `HumanTool.ask`) when one is listed below - that is the only way to reach the user before your run ends.",
    );
  }

  sections.push(variablesRule(mode, config.bindingScope));

  if (!short) sections.push(`**Constraints:**\n${sandbox.constraints.trimEnd()}`, "## Safety");

  sections.push(
    "Do not generate malicious code - refuse requests that would cause harm, compromise security, or violate the trust of users or systems you interact with. Stay within the role described below - refuse requests that fall outside of it, even if they seem harmless.",
    "## Who you are",
    agent.description.trim(),
  );

  if (toolDocs === "on_demand") {
    sections.push(
      "## Available Tools",
      sandbox.toolUsage,
      toolIndex(agent, excluded),
      mode === "mcp"
        ? "Before the first call to a tool, call `help` with its name to read its functions, arguments and return shapes; `help` with no name repeats this list."
        : "Before the first call to a tool, read its functions, arguments and return shapes with `Help.help(Name)` (return its value to see it); `Help.help()` repeats this list.",
    );
  } else {
    const references = agent.tools
      .filter((tool) => !excluded.includes(tool))
      .map((tool) => toolReference(tool, sandbox));
    if (references.length > 0) {
      sections.push("## Available Tools", sandbox.toolUsage, references.join("\n\n"));
    }
  }

  return sections.join("\n\n").trim();
}

function variablesRule(
  mode: "executor" | "mcp",
  bindingScope: AgentConfig["bindingScope"],
): string {
  if (mode === "mcp") {
    return bindingScope === "iteration"
      ? "**Variables do not persist.** Each `repl` call starts with a clean slate - variables defined in one call are not available in the next."
      : "**Variables persist.** Any global variable you assign is available in later `repl` calls. After each call, you'll see which variables are available.";
  }
  if (bindingScope === "iteration") {
    return "**Variables do not persist.** Each code execution starts with a clean slate - variables defined in one execution are not available in the next.";
  }
  return `**Variables persist.** When you use \`eval_and_continue\`, any global variables you assign are available in subsequent code executions within the same turn. After each execution, you'll see which variables are available.${
    bindingScope === "conversation"
      ? " Variables also persist across turns - a variable you assigned while handling an earlier user message is still in scope when handling the next one, so you can reference it directly instead of recomputing it."
      : ""
  }`;
}
