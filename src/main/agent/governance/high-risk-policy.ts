import path from "node:path";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ToolRiskLevel } from "../../platform/permission/permission-policy";

export type HighRiskReason =
  | "cross_workspace_write"
  | "external_network_write"
  | "input_control"
  | "high_risk_shell";

export interface HighRiskAssessment {
  isHighRisk: boolean;
  reason?: HighRiskReason;
  detail?: string;
}

const DESKTOP_EXEMPT_TOOL_ID = "computer_use_desktop";

function isComputerUseTool(toolId: string): boolean {
  return toolId === "computer_use" || toolId.startsWith("computer_use_");
}

function hasRisk(tool: Pick<ToolDefinition, "risk" | "risks">, target: ToolRiskLevel): boolean {
  if (tool.risk === target) return true;
  return Boolean(tool.risks?.includes(target));
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 判断目标路径是否解析到绑定的工作区根目录之外。
 * 相对路径按工作区根目录解析，防止 `../` 逃逸。
 */
export function isPathOutsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
  const trimmedRoot = workspaceRoot.trim();
  const trimmedTarget = targetPath.trim();
  if (!trimmedRoot || !trimmedTarget) return false;
  const resolvedRoot = path.resolve(trimmedRoot);
  const resolvedTarget = path.isAbsolute(trimmedTarget)
    ? path.resolve(trimmedTarget)
    : path.resolve(resolvedRoot, trimmedTarget);
  const rel = path.relative(normalizeForCompare(resolvedRoot), normalizeForCompare(resolvedTarget));
  if (rel === "") return false;
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** 按引号感知拆分复合 shell 命令为独立片段。 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote) {
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|") {
      if (ch === "|" && next === "|") i += 1;
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }

    if (ch === "&") {
      if (next === "&") i += 1;
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function executableBase(token: string): string {
  return token.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

function hasShortFlag(token: string, flagChar: string): boolean {
  return token.startsWith("-") && !token.startsWith("--") && token.slice(1).toLowerCase().includes(flagChar);
}

function checkSegmentHighRisk(segment: string): string | undefined {
  const tokens = tokenizeSegment(segment);
  if (tokens.length === 0) return undefined;

  const exec = executableBase(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((a) => a.toLowerCase());

  if (exec === "git") {
    const sub = lowerArgs[0];
    if (sub === "push" && lowerArgs.some((a) => a === "--force" || hasShortFlag(a, "f"))) {
      return "git push --force";
    }
    if (sub === "reset" && lowerArgs.includes("--hard")) {
      return "git reset --hard";
    }
    if (sub === "clean" && lowerArgs.some((a) => a === "--force" || hasShortFlag(a, "f"))) {
      return "git clean -f";
    }
  }

  if (exec === "rm") {
    const hasRecursive = lowerArgs.some((a) => a === "--recursive" || hasShortFlag(a, "r"));
    const hasForce = lowerArgs.some((a) => a === "--force" || hasShortFlag(a, "f"));
    if (hasRecursive && hasForce) {
      return "rm -rf";
    }
  }

  if (exec === "del" || exec === "erase") {
    const hasSubdir = lowerArgs.includes("/s");
    const hasQuietOrForce = lowerArgs.includes("/q") || lowerArgs.includes("/f");
    if (hasSubdir && hasQuietOrForce) {
      return `${exec} /s /q`;
    }
  }

  if (exec === "rmdir" || exec === "rd") {
    if (lowerArgs.includes("/s") && lowerArgs.includes("/q")) {
      return `${exec} /s /q`;
    }
  }

  if (exec === "remove-item") {
    if (lowerArgs.includes("-recurse") && lowerArgs.includes("-force")) {
      return "Remove-Item -Recurse -Force";
    }
  }

  return undefined;
}

/**
 * 识别不可逆高危 shell / git 变更命令（触发 `force_ask` 人工确认，而非直接放行）。
 * 灾难性命令（mkfs / format / dd / shutdown 等）由 `isCatastrophicCommand` 负责硬拒绝。
 */
export function isHighRiskShellCommand(command: string): { highRisk: boolean; detail?: string } {
  const trimmed = command.trim();
  if (!trimmed) return { highRisk: false };
  for (const segment of splitShellSegments(trimmed)) {
    const hit = checkSegmentHighRisk(segment);
    if (hit) return { highRisk: true, detail: hit };
  }
  return { highRisk: false };
}

function collectFallbackFileTargets(args: Record<string, unknown>): string[] {
  const targets: string[] = [];
  for (const key of ["path", "file", "target", "destination"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) targets.push(value);
  }
  return targets;
}

export interface AssessHighRiskInput {
  tool: Pick<ToolDefinition, "id" | "risk" | "risks" | "effectKind" | "pluginMeta" | "fileTargets">;
  args: Record<string, unknown>;
  toolContext?: ToolContext;
}

/**
 * 评估单次工具调用是否命中 L7 `force_ask` 高风险策略。
 */
export function assessHighRiskAction(input: AssessHighRiskInput): HighRiskAssessment {
  const { tool, args, toolContext } = input;

  // 1. 非豁免桌面控制动作（computer_use*，不含受独立通道门控的 computer_use_desktop）
  if (isComputerUseTool(tool.id) && tool.id !== DESKTOP_EXEMPT_TOOL_ID) {
    return { isHighRisk: true, reason: "input_control", detail: tool.id };
  }

  // 2. 不可逆高危 shell / git 命令
  if ((tool.id === "run_shell" || hasRisk(tool, "shell")) && typeof args.command === "string") {
    const shellHit = isHighRiskShellCommand(args.command);
    if (shellHit.highRisk) {
      return { isHighRisk: true, reason: "high_risk_shell", detail: shellHit.detail };
    }
  }

  // 3. 外部网络写入 / MCP 变更工具
  const isMutationEffect = tool.effectKind === "mutation" || tool.effectKind === "external_side_effect";
  if (isMutationEffect && hasRisk(tool, "network")) {
    return { isHighRisk: true, reason: "external_network_write", detail: tool.id };
  }

  // 4. 跨工作区破坏性写入/删除（当绑定了 resolvedWorkspaceRoot 且目标解析到根目录之外）
  const workspaceRoot = toolContext?.resolvedWorkspaceRoot;
  const isDestructiveWrite = hasRisk(tool, "fs-write") || isMutationEffect;
  if (workspaceRoot && isDestructiveWrite) {
    const targets = tool.fileTargets ? tool.fileTargets(args, toolContext) : collectFallbackFileTargets(args);
    for (const target of targets) {
      if (isPathOutsideWorkspace(target, workspaceRoot)) {
        return { isHighRisk: true, reason: "cross_workspace_write", detail: target };
      }
    }
  }

  return { isHighRisk: false };
}
