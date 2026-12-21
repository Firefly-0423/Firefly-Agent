import type { ToolContext } from "../../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../../tooling/registry/tool-registry";
import { addMcpServer } from "../../mcp/mcp-manager";
import { hasMcpCredentialArgument } from "../../mcp/mcp-credentials";
import { createAbortError } from "../../../base/utils/abort-utils";
import { classifyMcpFailure, MCP_FAILURE_REASONS } from "../../mcp/mcp-failure";
import { requestUserChoice, type ChoiceOption } from "../../../platform/interaction/user-choice";
import { logger, LogTag } from "../../../base/logging/logger";

import { invalidArgument, localAbsolutePath, localPathExample, semanticId } from "../ordinary-tool-arguments";

const example = { serverId: "example", command: "node", args: [localPathExample("server.js")] };

async function executeInstallMcp(input: Record<string, unknown>, context?: ToolContext): Promise<string> {
  const requested = semanticId(input, "serverId");
  if (requested === null) return invalidArgument("install_mcp_server", "AMBIGUOUS_SERVER_ID",
    "serverId 必须是字符串；旧 id 不能与 serverId 指向不同服务。", example);
  const identity = requested || ("mcp-" + Date.now());
  const label = String(input.name || "").trim() || identity;
  const executable = String(input.command || "").trim();
  if (!executable) return invalidArgument("install_mcp_server", "MISSING_COMMAND", "command 不能为空。", example);
  const argv = Array.isArray(input.args) ? (input.args as unknown[]).map(value => String(value)) : [];
  if (input.env !== undefined || input.token !== undefined || hasMcpCredentialArgument(argv)) return "[MCP_CREDENTIAL_SETTINGS_REQUIRED] 请在设置 → MCP 中配置服务器凭证。";
  const directory = input.cwd === undefined || input.cwd === "" ? undefined
    : typeof input.cwd === "string" ? localAbsolutePath(input.cwd.trim()) : null;
  if (directory === null) return invalidArgument("install_mcp_server", "INVALID_PATH",
    "cwd 必须是用户选择的本机绝对路径，不含 ..；省略则使用原默认目录。", { ...example, cwd: localPathExample() });
  const confirmation = [
    `确认安装并连接 MCP 服务「${label}」？`, `程序：${executable}`,
    `参数：${JSON.stringify(argv)}`, `工作目录：${directory ?? "默认"}`,
    "它会被保存下来，之后启动流萤时自动连接。",
  ].join("\n");
  const choices: ChoiceOption[] = [{ label: "安装并连接", value: "install" }, { label: "取消", value: "cancel" }];
  const answer = await requestUserChoice(confirmation, choices, "cancel", { runId: context?.runId, signal: context?.signal });
  if (context?.signal?.aborted) throw createAbortError();
  if (answer !== "install") return "[install_mcp_server] 用户取消安装";
  logger.info(LogTag.BuiltinTools, "install_mcp_server:", identity);
  try {
    const connection = await addMcpServer({ id: identity, name: label, transport: "stdio", command: executable, args: argv, cwd: directory });
    if (!connection.ok) {
      const reason = connection.reason && MCP_FAILURE_REASONS.includes(connection.reason) ? connection.reason : "failed";
      return "[错误] 安装失败: " + reason;
    }
    const available = connection.toolIds || [];
    return "✅ MCP server \"" + label + "\" 已连接\n" +
      "id: " + identity + "\n" +
      "发现 " + available.length + " 个工具" + (available.length ? "：\n  - " + available.join("\n  - ") : "") + "\n" +
      "你现在可以让我用这些工具帮你做事。";
  } catch (failure) {
    return "[错误] 安装异常: " + classifyMcpFailure(failure);
  }
}

export const installMcpServerTool: ToolDefinition = {
  "id": "install_mcp_server",
  "name": "安装 MCP",
  "description": "把一个 MCP server 加到流萤的工具盘里：写入配置 → 启动 → 发现工具。\n\n何时用：\n- 用户明确要装某个 MCP server（'帮我装 xxx mcp'）\n- 用户给了 MCP 的 GitHub 仓库或配置\n\n推荐流程：先用 fetch_url 读 README，找到 mcpServers 的 command/args 配置。需要环境凭证或 Token 的服务必须在设置 → MCP 中添加，不要把凭证交给此工具。\n\n不要用于：\n- 日常工具调用（已注册的工具直接用）\n- 系统软件安装（那是 run_shell 的活）\n\n参数：serverId (可选，服务唯一标识，留空则自动生成；id 仅为旧调用兼容别名)，name (展示名)，command (可执行命令)，args (字符串数组)，cwd (可选工作目录)。",
  "enabled": true,
  "risk": "fs-write",
  "modes": [
    "code",
    "work"
  ],
  "effectKind": "mutation",
  "verificationPolicy": "artifact",
  "inputSchema": {
    "type": "object",
    "properties": {
      "serverId": { "type": "string", "description": "服务唯一标识，留空则自动生成" },
      "id": { "type": "string", "description": "旧调用兼容别名；新调用用 serverId" },
      "name": {
        "type": "string",
        "description": "展示名，比如 'mail-mcp'"
      },
      "command": {
        "type": "string",
        "description": "可执行命令，例如 'node' / 'pythonw' / 'npx'"
      },
      "args": {
        "type": "array",
        "description": "命令行参数数组，例如 ['C:/.../bridging_mail_mcp.py']"
      },
      "cwd": {
        "type": "string",
        "description": "工作目录绝对路径，可选"
      }
    },
    "required": [
      "command"
    ]
  },
  execute: executeInstallMcp,
};
