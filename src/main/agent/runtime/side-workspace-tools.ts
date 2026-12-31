import { isLiveSideChatLease, type SideChatLease } from "../../platform/interaction/side-chat-owner";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { isNativeSearchTextSource } from "../tools/search-code-tools";
import { areAllTargetsStrictlyInsideWorkspace } from "../governance/workspace-trust";

/** Only the existing native, target-enumerating workspace tools. The Shell, desktop,
 * network and external plugin/MCP grants are not inherited from a selected folder. */
const nativeFileTools = new Set(["read_file","list_dir","write_file","str_replace","apply_patch","search_text","search_code","ast_grep_search","ast_grep_replace"]);
export function isSideWorkspaceTool(tool: ToolDefinition): boolean {
  return tool.enabled && !tool.pluginMeta && !tool.mcpServerId && nativeFileTools.has(tool.id) && typeof tool.fileTargets === "function";
}
export function allowsSideWorkspaceTool(lease: SideChatLease, tool: ToolDefinition, args: Record<string,unknown>, root: string | undefined, context?:ToolContext): boolean {
  try {
    if (!isLiveSideChatLease(lease) || lease.mode === "chat" || !root || lease.workspaceRoot !== root
        || !lease.workspaceCurrent() || !isSideWorkspaceTool(tool)
        || tool.id==="search_text"&&!isNativeSearchTextSource(tool)) return false;
    const targets = tool.fileTargets!(args,tool.id==="search_text"?context:{userQuery:"",resolvedWorkspaceRoot:root,mode:lease.mode});
    return areAllTargetsStrictlyInsideWorkspace(targets,root);
  } catch { return false; }
}
