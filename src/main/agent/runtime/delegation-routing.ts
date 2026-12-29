import { ordinaryCompanions, researchPool } from "./companion-capability";
import path from "node:path";
import type { AgentProfile } from "../../../shared/agent-profile";
import type { ChatMessage, ToolCall } from "../../model/providers/types";
import { isNativeSearchTextSource } from "../tools/search-code-tools";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { DelegationCapability, DelegationRouting } from "../loop/run-ports";
import { tryParseToolCallArgs } from "../loop/types";

const capabilityBindings = [
  { id: "researcher", representative: "research", description: "只读检查工作区中的文件与代码证据；不修改文件。" },
  { id: "coder", representative: "implementation", description: "串行修改文件，只使用父任务已经授权的本地文件工具，仍走原审批。" },
] as const;

const localReadTools: ReadonlySet<string> = new Set(["read_file", "list_dir", "search_code", "search_text", "ast_grep_search"]);
const localWriteTools: ReadonlySet<string> = new Set(["write_file", "apply_patch", "str_replace"]);
export function selectCapabilityProfiles(
  profiles: readonly AgentProfile[], tools: readonly ToolDefinition[], selectedDesktopWorkspace=false, namedPartners=true,
): { capabilities: DelegationCapability[]; profiles: AgentProfile[]; resolvePartner(capability: string, requested?: string, researchSlot?: number, busy?: (nickname: string) => boolean): string | undefined } {
  const capabilities: DelegationCapability[] = [], selected: AgentProfile[] = [];
  const write = tools.filter(tool => !tool.pluginMeta && tool.risk === "fs-write" && localWriteTools.has(tool.id));
  const read = tools.filter(tool => !tool.pluginMeta && tool.effectKind === "read"
    && localReadTools.has(tool.id) && (tool.risk === "fs-read" || selectedDesktopWorkspace&&tool.id==="search_text"&&tool.risk==="safe"&&isNativeSearchTextSource(tool)));
  for (const { id, representative, description } of capabilityBindings) {
    if (id === "coder" && write.length === 0) continue;
    const eligible = id === "coder" ? [...read, ...write] : read;
    const partners: {id: string; label: string}[] = [];
    for (const partnerId of namedPartners ? ordinaryCompanions[id] : [representative]) {
      const profile = profiles.find(item => item.id === partnerId);
      if (!profile) continue;
      const allowedToolIds = eligible.map(tool => tool.id).filter(toolId => profile.allowedToolIds.includes(toolId));
      if (!allowedToolIds.length) continue;
      partners.push({id: profile.id, label: profile.nickname});
      selected.push({ ...profile, allowedToolIds,
        systemPrompt: profile.systemPrompt + "\n" + description + "不得扩大主代理的任务范围或权限。只按本次目标和完成条件返回证据。" });
    }
    if (partners.length) capabilities.push({ id, description, ...(namedPartners ? { partners } : {}) });
  }
  return { capabilities, profiles: selected, resolvePartner(capability, requested, researchSlot, busy) {
    const offer = capabilities.find(c => c.id === capability);
    if (!offer) return undefined;
    if (requested !== undefined) return offer.partners?.find(p => p.id === requested)?.id;
    if (researchSlot !== undefined && offer.id === "researcher" && offer.partners) {
      const researchers = offer.partners.filter(p => researchPool.some(id => id === p.id));
      for (let i = 0; i < researchers.length; i++) {
        const next = researchers[(researchSlot + i) % researchers.length]!;
        if (!busy?.(next.label)) return next.id;
      }
      return undefined;
    }
    return offer.partners?.[0]?.id ?? capabilityBindings.find(c => c.id === offer.id)?.representative;
  } };
}

const editPrefix = /^(?:change|edit|update|replace|adjust|fix|set|modify)\b|^(?:请)?(?:只?修改|只?改|只?调整|只?更新|把|将|在)/iu;
const readPrefix = /^(?:read|inspect|open|show|view|check)\b|^(?:请)?(?:只?读|只?查看|只?看|检查|打开)/iu;
const widerRequest = /[\r\n]|\b(?:then|also|across|and|all|each|delegate|review|run|test|tests|build|install|rename|move|migrate)\b|(?:顺便|同时|并且|再去|批量|所有|多个|并行|委派|分派|审查|构建|测试)|https?:/iu;
// Keep the existing edit rubric for every caller, particularly the plugin RPC.
const editSourcePath = /(?<![\p{L}\p{N}_.@:/\\-])(?:\.[/\\])?(?:[\p{L}\p{N}_.@-]+[/\\])*[\p{L}\p{N}_.@-]+\.(?:tsx?|mjs|cjs|jsx?|jsonc?|ya?ml|toml|css|scss|html|vue|py|rs|go|java|kt|sql)(?![\p{L}\p{N}_.@/\\-])/giu;
const readSourcePath = /(?<![\p{L}\p{N}_.@:/\\-])(?:\.[/\\])?(?:[\p{L}\p{N}_.@-]+[/\\])*[\p{L}\p{N}_.@-]+\.(?:tsx?|mjs|cjs|jsx?|jsonc?|ya?ml|toml|css|scss|html|vue|py|rs|go|java|kt|sql|md|txt|csv)(?![\p{L}\p{N}_@/\\-]|\.[\p{L}\p{N}_.@/\\-])/giu;

function explicitSingleFileTarget(
  message: ChatMessage | undefined, root: string | undefined, canEdit: boolean, directDesktopRead: boolean,
): string | undefined {
  if (!root || !path.isAbsolute(root) || message?.role !== "user" || typeof message.content !== "string") return undefined;
  const text = message.content.trim();
  if (text.length > 500 || widerRequest.test(text)) return undefined;
  const filePattern = canEdit && editPrefix.test(text) ? editSourcePath
    : directDesktopRead && readPrefix.test(text) ? readSourcePath : undefined;
  if (!filePattern) return undefined;
  const matched = [...new Set(Array.from(text.matchAll(filePattern), match => match[0].replace(/\\/g, "/")))];
  if (matched.length !== 1 || matched[0].split("/").includes("..")) return undefined;
  const target = path.resolve(root, matched[0]);
  const relative = path.relative(root, target);
  return !relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ? undefined : target;
}

const fileEditToolIds = new Set(["read_file", "write_file", "str_replace", "apply_patch"]);
const localFlowToolIds = new Set(["update_todo", "read_tool_result", "load_artifact"]);
const planToolIds = new Set(["enter_plan_mode", "write_plan", "ask_user", "confirm_uncertain_effect"]);

/** This cannot authorize anything. It only withholds delegation until the run needs a broader plan. */
export function createDelegationRouting(input: {
  message: ChatMessage | undefined;
  workspaceRoot?: string;
  needsFullPlan: boolean;
  localResearchBatch?: true;
  researchConcurrency?: number;
  tools: readonly ToolDefinition[];
  capabilities: readonly DelegationCapability[];
}): DelegationRouting {
  const registered = new Map(input.tools.map(tool => [tool.id, tool]));
  const canEdit = registered.has("write_file") || registered.has("str_replace") || registered.has("apply_patch");
  const directTarget = !input.needsFullPlan && registered.has("read_file")
    ? explicitSingleFileTarget(input.message, input.workspaceRoot, canEdit, input.localResearchBatch === true) : undefined;
  let direct = directTarget !== undefined;
  return {
    capabilities: input.capabilities,
    ...(input.localResearchBatch ? { localResearchBatch: true as const, researchConcurrency: input.researchConcurrency } : {}),
    available: () => !direct && input.capabilities.length > 0,
    userScopeChanged: () => { direct = false; },
    observeTools: (calls: readonly ToolCall[]) => {
      if (!direct) return;
      for (const call of calls) {
        if (localFlowToolIds.has(call.name)) continue;
        const definition = registered.get(call.name);
        if (!definition && !planToolIds.has(call.name)) continue;
        const args = tryParseToolCallArgs(call);
        if (!args) continue;
        // Reuse the tool's own target parser, so a single-file apply_patch does not
        // promote and a multi-file patch or rename does. This is not a permission check.
        let staysOnTarget = false;
        if (definition && !definition.pluginMeta && fileEditToolIds.has(call.name)) {
          try {
            const targets = definition.fileTargets?.(args, { userQuery: "", resolvedWorkspaceRoot: input.workspaceRoot }) ?? [];
            staysOnTarget = targets.length > 0 && targets.every(target => path.isAbsolute(target) && path.normalize(target) === directTarget);
          } catch { /* A target we cannot establish follows the broader route. */ }
        }
        if (!staysOnTarget) { direct = false; return; }
      }
    },
  };
}
