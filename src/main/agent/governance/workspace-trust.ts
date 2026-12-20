import fs from "node:fs";
import path from "node:path";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { protectedFilePolicy } from "../tools/protected-file-targets";

const windows = process.platform === "win32";

export type WorkspaceTrustMissingReason =
  | "os_sandbox_inactive"
  | "network_not_denied"
  | "workspace_unauthorized"
  | "git_unprotected";

export interface WorkspaceTrustProbe {
  /**
   * 真实 OS 级沙箱是否已启用（文件系统隔离生效）。
   * 生产默认 false；严禁将旧版 sandbox-exec.ts 的 `filesystem.disabled: true` 视为已启用。
   */
  isOsSandboxActive?: (workspaceRoot: string) => boolean;
  /** OS 级沙箱是否已强制 `network: deny-all`。生产默认 false。 */
  isNetworkDenied?: (workspaceRoot: string) => boolean;
  /** 工作区是否经过显式授权绑定。 */
  isWorkspaceAuthorized?: (workspaceRoot: string, toolContext?: ToolContext) => boolean;
  /** 工作区根目录是否存在有效 Git 仓库保护（`.git` 目录或 worktree/submodule `.git` 文件）。 */
  isGitProtected?: (workspaceRoot: string) => boolean;
}

export interface WorkspaceTrustState {
  workspaceRoot: string;
  osSandboxActive: boolean;
  networkDenied: boolean;
  workspaceAuthorized: boolean;
  gitProtected: boolean;
  allSatisfied: boolean;
  missingPreconditions: readonly WorkspaceTrustMissingReason[];
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return windows ? resolved.toLowerCase() : resolved;
}

function isRelOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function canonicalExistingPrefix(absolute: string): string | undefined {
  const suffix: string[] = [];
  for (let prefix = absolute; ; prefix = path.dirname(prefix)) {
    try {
      const real = fs.realpathSync.native(prefix);
      let combined = path.resolve(path.join(real, ...suffix));
      if (windows && combined.startsWith("\\\\?\\")) {
        combined = combined.slice(4);
      }
      return path.normalize(combined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(prefix) === prefix) {
        return undefined;
      }
      try {
        // 悬空符号链接/联接点不得视作合法新建路径
        fs.lstatSync(prefix);
        return undefined;
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
      suffix.unshift(path.basename(prefix));
    }
  }
}

function hasGitSegment(relativePath: string): boolean {
  if (!relativePath) return false;
  const parts = relativePath.split(path.sep);
  return parts.some((part) => (windows ? part.toLowerCase() : part) === ".git");
}

function hasValidGitRoot(workspaceRoot: string): boolean {
  if (!workspaceRoot) return false;
  const gitPath = path.join(workspaceRoot, ".git");
  try {
    const stat = fs.lstatSync(gitPath);
    if (stat.isDirectory()) return true;
    if (stat.isFile() && stat.size > 0 && stat.size <= 4096) {
      const content = fs.readFileSync(gitPath, "utf8").trim();
      return /^gitdir:\s*\S+/i.test(content);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 评估工作区是否同时满足全部三项受控自动放行前提：
 * 1. 真实 OS 沙箱激活且 `network: deny-all` (`osSandboxActive && networkDenied`)
 * 2. 工作区已显式授权 (`workspaceAuthorized`)
 * 3. 工作区根目录具备有效 Git 保护 (`gitProtected`)
 *
 * 单独满足 Git 保护绝不授予写权限。
 */
export function assessWorkspaceTrust(
  workspaceRoot: string | undefined,
  options?: {
    probe?: WorkspaceTrustProbe;
    toolContext?: ToolContext;
  },
): WorkspaceTrustState {
  const trimmed = workspaceRoot?.trim() ?? "";
  const resolvedRoot = trimmed ? path.resolve(trimmed) : "";
  const probe = options?.probe;

  const osSandboxActive = resolvedRoot && probe?.isOsSandboxActive
    ? Boolean(probe.isOsSandboxActive(resolvedRoot))
    : false;
  const networkDenied = resolvedRoot && probe?.isNetworkDenied
    ? Boolean(probe.isNetworkDenied(resolvedRoot))
    : false;
  const strictPolicy = options?.toolContext?.strictWorkspacePolicy;
  const strictAuthorized = Boolean(
    resolvedRoot
    && strictPolicy
    && strictPolicy.isGrantActive()
    && normalizeForCompare(strictPolicy.rootPath) === normalizeForCompare(resolvedRoot),
  );
  const workspaceAuthorized = resolvedRoot
    ? (probe?.isWorkspaceAuthorized
      ? Boolean(probe.isWorkspaceAuthorized(resolvedRoot, options?.toolContext))
      : strictAuthorized)
    : false;
  const gitProtected = resolvedRoot
    ? (probe?.isGitProtected
      ? Boolean(probe.isGitProtected(resolvedRoot))
      : hasValidGitRoot(resolvedRoot))
    : false;

  const missingPreconditions: WorkspaceTrustMissingReason[] = [];
  if (!osSandboxActive) missingPreconditions.push("os_sandbox_inactive");
  if (!networkDenied) missingPreconditions.push("network_not_denied");
  if (!workspaceAuthorized) missingPreconditions.push("workspace_unauthorized");
  if (!gitProtected) missingPreconditions.push("git_unprotected");

  return {
    workspaceRoot: resolvedRoot,
    osSandboxActive,
    networkDenied,
    workspaceAuthorized,
    gitProtected,
    allSatisfied: osSandboxActive && networkDenied && workspaceAuthorized && gitProtected,
    missingPreconditions,
  };
}

/**
 * 严格校验并解析目标路径到已授权工作区根目录之内（返回规范化后的绝对路径）：
 * - 拒绝空路径、NUL 字符、`..` 越界、符号链接/联接点逃逸及悬空链接
 * - 拒绝 `.git` 内部路径及 `protectedFilePolicy()` 拦截的任何受保护路径
 */
export function resolveTargetStrictlyInsideWorkspace(targetPath: string, workspaceRoot: string): string | undefined {
  const trimmedRoot = workspaceRoot.trim();
  const trimmedTarget = targetPath.trim();
  if (!trimmedRoot || !trimmedTarget) return undefined;
  if (trimmedRoot.includes("\0") || trimmedTarget.includes("\0")) return undefined;

  const resolvedRoot = path.resolve(trimmedRoot);
  const resolvedTarget = path.isAbsolute(trimmedTarget)
    ? path.resolve(trimmedTarget)
    : path.resolve(resolvedRoot, trimmedTarget);

  const lexicalRel = path.relative(normalizeForCompare(resolvedRoot), normalizeForCompare(resolvedTarget));
  if (isRelOutside(lexicalRel) || hasGitSegment(lexicalRel)) return undefined;

  const isProtected = protectedFilePolicy();
  if (isProtected(resolvedTarget)) return undefined;

  const canonicalRoot = canonicalExistingPrefix(resolvedRoot) ?? resolvedRoot;
  const canonicalTarget = canonicalExistingPrefix(resolvedTarget);
  if (!canonicalTarget) return undefined;

  const canonicalRel = path.relative(normalizeForCompare(canonicalRoot), normalizeForCompare(canonicalTarget));
  if (isRelOutside(canonicalRel) || hasGitSegment(canonicalRel)) return undefined;

  if (isProtected(canonicalTarget)) return undefined;

  return canonicalTarget;
}

export function isTargetStrictlyInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
  return resolveTargetStrictlyInsideWorkspace(targetPath, workspaceRoot) !== undefined;
}

export function areAllTargetsStrictlyInsideWorkspace(
  targets: readonly string[],
  workspaceRoot: string,
): boolean {
  if (targets.length === 0) return false;
  return targets.every((target) => isTargetStrictlyInsideWorkspace(target, workspaceRoot));
}
