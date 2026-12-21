import { isCatastrophicCommand } from "../tools/shell-execution-policy";
import { isHighRiskShellCommand } from "./high-risk-policy";
import { isTargetStrictlyInsideWorkspace, type WorkspaceTrustState } from "./workspace-trust";

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);
const ALLOWED_PACKAGE_SCRIPTS = new Set(["build", "test", "lint", "typecheck"]);
const ALLOWED_CARGO_SUBCOMMANDS = new Set(["check", "test", "build", "clippy"]);
const DISALLOWED_COMMANDS = new Set([
  "curl",
  "wget",
  "npx",
  "pnpx",
  "dlx",
  "pip",
  "pip3",
  "apt",
  "apt-get",
  "brew",
  "choco",
  "winget",
  "scoop",
]);

function executableBase(token: string): string {
  return token.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

function tokenizeSimpleCommand(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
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

  if (quote !== null) return undefined;
  if (current) tokens.push(current);
  return tokens;
}

/**
 * 拒绝任何可能跨工作区逃逸、拼接或重定向的 shell 控制语法。
 */
function hasDisallowedShellSyntax(command: string): boolean {
  return (
    command.includes("&&")
    || command.includes("||")
    || command.includes(";")
    || command.includes("|")
    || command.includes(">")
    || command.includes("<")
    || command.includes("\n")
    || command.includes("\r")
    || command.includes("`")
    || command.includes("$(")
    || command.includes("&")
  );
}

/**
 * 识别严格离线的本地构建/测试/检查命令。
 * 拒绝联网拉取、包安装、发布、git 远端命令、npx、重定向/拼接以及任何高危/灾难性命令。
 */
export function isOfflineRoutineBuildCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (hasDisallowedShellSyntax(trimmed)) return false;
  if (isCatastrophicCommand(trimmed)) return false;
  if (isHighRiskShellCommand(trimmed).highRisk) return false;

  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) return false;

  const exec = executableBase(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((a) => a.toLowerCase());

  if (DISALLOWED_COMMANDS.has(exec)) return false;

  if (exec === "git") return false;

  if (exec === "tsc" || exec === "vitest" || exec === "jest" || exec === "pytest") {
    return true;
  }

  if (exec === "cargo") {
    const sub = lowerArgs[0];
    return Boolean(sub && ALLOWED_CARGO_SUBCOMMANDS.has(sub) && lowerArgs.includes("--offline"));
  }

  if (PACKAGE_MANAGERS.has(exec)) {
    const first = lowerArgs[0];
    if (!first) return false;
    if (first === "run") {
      const script = lowerArgs[1];
      return Boolean(script && ALLOWED_PACKAGE_SCRIPTS.has(script));
    }
    return false;
  }

  if (exec === "node") {
    return lowerArgs[0] === "--test";
  }

  if (exec === "go") {
    return lowerArgs[0] === "test";
  }

  return false;
}

export interface OfflineBuildPolicyInput {
  command: string;
  trust: WorkspaceTrustState;
  cwd?: string;
  workspaceRoot?: string;
}

/**
 * 判定离线构建命令是否可在统一三前提沙箱门控下受控自动放行。
 */
export function canAutoAllowOfflineBuild(input: OfflineBuildPolicyInput): boolean {
  const { command, trust, cwd } = input;
  if (!trust.allSatisfied) return false;

  const root = input.workspaceRoot?.trim() || trust.workspaceRoot;
  if (!root) return false;

  if (cwd !== undefined && cwd.trim() !== "") {
    if (!isTargetStrictlyInsideWorkspace(cwd, root)) return false;
  }

  if (isCatastrophicCommand(command)) return false;
  if (isHighRiskShellCommand(command).highRisk) return false;

  return isOfflineRoutineBuildCommand(command);
}
