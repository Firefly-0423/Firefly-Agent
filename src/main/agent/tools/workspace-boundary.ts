import path from "node:path";
import { getCurrentLevel } from "../../platform/permission/permission";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError, type ToolEffectState } from "../../tooling/registry/tool-execution-error";
import { isPlanReadOnly } from "./plan-mode";
import { assertUnprotectedFileTargets } from "./protected-file-targets";

function normalizeRootForCompare(root: string): string {
  return path.win32.normalize(root.replace(/^\\\\\?\\/, "").replace(/\//g, "\\")).replace(/\\+$/, "").toLowerCase();
}

/** Filesystem write-denial check; approval and operation ownership remain with the dispatcher.
 * Legacy `project-read-only` and `scoped` workspace containment levels have been removed:
 * `read-only` denies writes while allowing reads, and approved `per-action` / `full` calls
 * are unrestricted. Strict workspace-auto contexts return their bound canonical root and never
 * fall back to path-based I/O.
 */
export function workspaceRestriction(access: "read" | "write", context?: ToolContext, _platform = process.platform): string | undefined {
  // 运行快照与实时全局档位取交集：运行中降级也必须收紧，与 prepareToolRuntime 的口径一致。
  const snapshot = context?.fileAccessLevel;
  // allow_all（定时/渠道无人值守）的快照本就是 full，派发与 run_shell 都绕过实时档位，这里保持一致。
  const levels: AgentFileAccessLevel[] = snapshot === undefined ? []
    : context?.permissionMode === "allow_all" ? [snapshot] : [snapshot, getCurrentLevel()];
  const strict = context?.strictWorkspacePolicy;
  if (access === "write") {
    if (strict && context?.conversationId && isPlanReadOnly(context.conversationId)) {
      throw new ToolExecutionError("E_FILESYSTEM_READ_ONLY", "当前计划模式不允许写入文件", "permission_denied");
    }
    const effectiveLevels = strict ? [...levels, getCurrentLevel()] : levels;
    if (effectiveLevels.some(level => level === "read-only")) {
      throw new ToolExecutionError("E_FILESYSTEM_READ_ONLY", "当前会话不允许写入文件", "permission_denied");
    }
  }
  if (!strict) return undefined;
  if (!strict.isGrantActive()) {
    throw new ToolExecutionError("E_WORKSPACE_GRANT_REVOKED", "工作区自动审批授权已撤销或失效", "permission_denied", false, "not_applied");
  }
  const root = strict.rootPath.trim();
  if (!root) {
    throw new ToolExecutionError("E_WORKSPACE_BOUNDARY", "严格工作区缺少授权根目录", "permission_denied", false, "not_applied");
  }
  if (context?.resolvedWorkspaceRoot && normalizeRootForCompare(context.resolvedWorkspaceRoot) !== normalizeRootForCompare(root)) {
    throw new ToolExecutionError("E_WORKSPACE_BOUNDARY", "严格工作区根目录不一致", "permission_denied", false, "not_applied");
  }
  return root;
}

/** Direct-path callers must recheck after an await or subscriber callback. */
export function assertWorkspacePathFallback(file: string, access: "read" | "write", context?: ToolContext, effectState: ToolEffectState = "not_applied"): void {
  try {
    assertWorkspaceBoundary(file, access, context);
  } catch (error) {
    if (error instanceof ToolExecutionError && effectState === "unknown") throw new ToolExecutionError(error.code, error.message, error.category, error.retryable, effectState);
    throw error;
  }
  if (context?.strictWorkspacePolicy || (access === "write" && context?.codeWritePilot)) {
    throw new ToolExecutionError("E_WORKSPACE_PATH_FALLBACK_DENIED", "严格工作区模式禁止回退到路径读写", "permission_denied", false, effectState);
  }
}

/** Shared operation-site guard for both path-based and strict handle-based I/O. */
export function assertWorkspaceBoundary(file: string, access: "read" | "write", context?: ToolContext): void {
  assertUnprotectedFileTargets([file]);
  workspaceRestriction(access, context);
}
