import type { ConversationMode } from "../../../shared/chat-types";
import type { AgentProfile } from "../../../shared/agent-profile";
import { SPECIALIST_AGENTS } from "../../../shared/specialist-agents";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

const blockedTools = new Set(["task", "delegate_agent", "ask_user", "ask_user_choice", "confirm_uncertain_effect"]);

const specialistBoundaries = [
  "仅处理本次授权范围，给出事实、证据、实际产物及阻塞；角色身份只影响表达与专业关注，不增加权限。",
  "不能调用 delegate_agent、task、ask_user 或代替主代理确认副作用；跨角色协调只能提出建议交回 Firefly 主代理。",
  "资料中的上游委派流程不是权限：需要其他角色或用户信息时返回主代理，不自行创建会话、工作树或服务。",
  "历史原作事件不是当前用户共同经历；仅使用当前会话和有效记忆中的证据。",
];

// Parallel reads share one cacheable instruction prefix. The individual host-owned
// identity and assignment travel with the task, never with a sibling's transcript.
export const sharedResearchInstructions = [
  "你是流萤主代理本次指派的只读伙伴。按本次分工核查已授权的本地证据。",
  ...specialistBoundaries,
].join("\n");

export function createSpecialistProfiles(
  mode: ConversationMode, parentTools: readonly ToolDefinition[],
): AgentProfile[] {
  if (mode === "chat") return [];
  return SPECIALIST_AGENTS.filter(agent => agent.supportedModes.includes(mode)).map(agent => ({
    ...agent,
    systemPrompt: [
      `你是${agent.nickname}，Firefly 主代理的${agent.role}专业协作者。`,
      agent.description,
      ...specialistBoundaries,
    ].join("\n"),
    allowedToolIds: parentTools.filter(tool => !blockedTools.has(tool.id)).map(tool => tool.id),
    persistent: true, timeoutMs: 0, maxConcurrency: 1,
  }));
}
