import type { AgentExecutionMode, FireflyRunOptions } from "../../agent/runtime/firefly-agent";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { readMainAttachmentGrant, type MainAttachmentGrant } from "../../memory/context/main-attachment-projection";
import type { ChannelToolSandbox } from "./settings-store";
import type { ChannelChatType, ChannelId } from "../../conversation/channels/channel-types";

export type ChannelAgentPolicy = {
  permissionMode: NonNullable<FireflyRunOptions["permissionMode"]>;
  includeInteractiveTools: boolean;
  exposeTools: boolean;
  executionMode: AgentExecutionMode;
};

export function resolveChannelAgentPolicy(toolSandbox: ChannelToolSandbox, context?: { channel?: ChannelId; chatType?: ChannelChatType }): ChannelAgentPolicy {
  const groupRestricted = (context?.channel === "qq" || context?.channel === "qqbot") && context.chatType === "group";
  const toolsAllowed = !groupRestricted && toolSandbox === "all";
  return {
    executionMode: toolsAllowed ? "work" : "chat",
    exposeTools: toolsAllowed,
    includeInteractiveTools: false,
    permissionMode: "normal",
  };
}

type TurnAttachment = { grant: MainAttachmentGrant; sessionId: string; userTurnId: string };

/** Role, risk labels, desktop settings and remote arguments cannot create a file grant. */
function attachmentSummary(turn: TurnAttachment): ToolDefinition {
  return { id: "channel_attachment_summary", name: "Attachment summary",
    description: "Count images and documents attached to this incoming message. Takes no arguments.",
    enabled: true, modes: ["work"], risk: "fs-read", effectKind: "read", verificationPolicy: "none",
    inputSchema: { type: "object", properties: {} },
    execute: async args => {
      if (Object.keys(args).length) throw Error("CHANNEL_TOOL_ARGUMENT_DENIED");
      const source = readMainAttachmentGrant(turn.grant);
      if (source.sessionId !== turn.sessionId || source.userTurnId !== turn.userTurnId) throw Error("CHANNEL_TOOL_SCOPE_DENIED");
      const images = source.attachments.filter(a => a.kind === "image").length;
      return JSON.stringify({ images, documents: source.attachments.length - images });
    },
  };
}

export function enforceChannelAgentPolicy(options: FireflyRunOptions, policy: ChannelAgentPolicy, turn?: TurnAttachment): void {
  const tools = policy.exposeTools && turn ? [attachmentSummary(turn)] : [];
  options.tools = tools;
  options.channelToolsOnly = true;
  options.interactiveTools = false;
  options.permissionMode = policy.permissionMode;
  options.approvals = "refuse";
  options.allowDelegation = false;
  options.allowedBuiltinToolIds = new Set();
  options.toolSystemContent = "";
  options.skillLayerContent = "";
  options.availableSkills = [];
  delete options.workspaceAutoPermit;
  delete options.requestUserClarification;
  delete options.collectTurnPluginContext;
  delete options.workReadScopes;
  delete options.resolvedWorkspaceRoot;
  const capabilities = options.capabilities;
  if (capabilities) options.capabilities = { ...capabilities, tools, toolIds: new Set(tools.map(t => t.id)), skills: [], skillIds: new Set() };
}
