import type { AgentProfile } from "../../../shared/agent-profile";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { RunCapabilities } from "./run-capabilities";

const CHILD_BLOCKED_TOOLS = new Set(["task", "delegate_agent", "ask_user", "ask_user_choice", "confirm_uncertain_effect"]);

export function resolveAgentCapabilities(
  profile: AgentProfile,
  mode: "work" | "code",
  parentTools: readonly ToolDefinition[],
): RunCapabilities {
  if (!profile.supportedModes.includes(mode)) throw new Error("AGENT_MODE_UNAVAILABLE");
  const allowedTools = new Set(profile.allowedToolIds);
  const tools = parentTools.filter(tool => allowedTools.has(tool.id) && !CHILD_BLOCKED_TOOLS.has(tool.id));
  return { mode, tools, toolIds: new Set(tools.map(tool => tool.id)) };
}
