import type { ConversationMode } from "../../../shared/chat-types";
import type { WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { getCurrentLevel } from "../../platform/permission/permission";
import { policyForTool } from "../../platform/permission/permission-policy";
import { resolveChatContextTimezone } from "../../model/text/chat-time-context";
import { getDateLocale } from "../../base/identity/locale-context";
import { resolveUserAddress } from "../../../shared/user-address";

export interface ModelInfo { multimodal?: boolean; model: string; provider: string }
export interface UserInfoContext { timezone?: string; callPreference?: string; nickname?: string }
export interface EnvironmentContextScope {
  mode: ConversationMode;
  tools: readonly ToolDefinition[];
  workspaceAuthority?: WorkspaceRunAuthority | null;
  includeCurrentTime?: boolean;
  includeImageCapability?: boolean;
}

// A date-relative request needs the clock; a general conversation does not.
// Existing conversation timestamps and elapsed intervals have their own owner.
export function needsCurrentClock(text: string): boolean {
  return /(?:当前(?:时间|日期|时区)|现在.{0,8}(?:几点|日期|星期几|周几|时间)|今天|明天|昨天|后天|本周|上周|下周|本月|上月|下月|今年|去年|明年|\b(?:today|tomorrow|yesterday|current (?:date|time|time zone)|what time is it|what day is it|this (?:week|month|year)|next (?:week|month|year)|last (?:week|month|year))\b)/iu.test(text);
}

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
function formatDate(d: Date, tz: string): string {
  const options: Intl.DateTimeFormatOptions = {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  };
  let fields: Intl.DateTimeFormatPart[];
  try { fields = new Intl.DateTimeFormat(getDateLocale(), options).formatToParts(d); }
  catch { fields = new Intl.DateTimeFormat("zh-CN", options).formatToParts(d); }
  const field = (kind: Intl.DateTimeFormatPartTypes) => fields.find(part => part.type === kind)?.value ?? "";
  const year = field("year"), month = field("month"), day = field("day");
  const localizedWeekday = field("weekday");
  const weekday = localizedWeekday && /[周星期]/.test(localizedWeekday)
    ? localizedWeekday : weekdays[new Date(Date.UTC(+year, +month - 1, +day)).getUTCDay()];
  return `${year}-${month}-${day} ${weekday} ${field("hour")}:${field("minute")}`;
}
function platformFamily(): string {
  switch (process.platform) {
    case "win32": return "Windows";
    case "darwin": return "macOS";
    case "linux": return "Linux";
    default: return process.platform;
  }
}

// These native tools have absolute path arguments in the existing contract.
// write_file/apply_patch/search_text already support workspace-relative inputs.
const absoluteLocators = new Set(["read_file", "list_dir", "read_image", "str_replace"]);
function hasEffectiveNativeTool(tools: readonly ToolDefinition[], name: string): boolean {
  return tools.some(tool => tool.id === name && tool.enabled && !tool.pluginMeta && !tool.mcpServerId
    && policyForTool(getCurrentLevel(), tool) !== "deny");
}

/** Main alone selects the model-visible subset. Never read OS usernames, home paths, MCP inventory,
 * or arbitrary profile fields to write a prompt. The execution owner still checks all permissions. */
export function buildEnvironmentContext(modelInfo: ModelInfo | undefined, userInfo: UserInfoContext | undefined, scope: EnvironmentContextScope): string {
  const sections: string[] = [];
  if (scope.mode !== "chat") {
    sections.push(`- 操作系统：${platformFamily()}`);
    const shell = scope.mode === "code" && hasEffectiveNativeTool(scope.tools, "run_shell");
    const authority = scope.workspaceAuthority;
    if (authority?.binding.bindingId && authority.directoryCurrent()) {
      const { displayName, workspaceRoot } = authority.binding;
      // A display label is data, not a second path or an instruction.
      const logicalName = displayName.trim().replace(/[\r\n]/g, " ");
      const name = logicalName && !/[\\/]/.test(logicalName) ? logicalName : "当前授权项目";
      sections.push("[当前项目工作区]", `项目名称：${name}`);
      if (shell || [...absoluteLocators].some(id => hasEffectiveNativeTool(scope.tools, id))) sections.push(`可信根目录：${workspaceRoot}`);
      sections.push("所有本地文件的读取、创建与生成都必须遵守宿主当前授权的工作区范围；不得写入桌面、下载目录或其他目录。没有可信路径时不要猜测。");
    }
    if (shell) sections.push("- 命令解释器：cmd（默认）；仅显式请求 bash 且宿主实际确认可用时才使用 bash。");
  }
  if (scope.includeCurrentTime) {
    const timezone = resolveChatContextTimezone(userInfo?.timezone);
    sections.push(`- 当前时间：${formatDate(new Date(), timezone)}（时区 ${timezone}）`,
      "时区仅用于时间计算，不代表所在地；不能据此推断城市。");
  }
  if (scope.includeImageCapability || hasEffectiveNativeTool(scope.tools, "read_image")) {
    sections.push(`- 当前模型是否支持查看图片：${modelInfo?.multimodal === true ? "支持" : "不支持（看不了图片，必须如实说明）"}`);
  }
  if (userInfo?.callPreference?.trim() || userInfo?.nickname?.trim()) {
    sections.push(`- 称呼使用：在重要提问或确认时，可以自然使用一次「${resolveUserAddress(userInfo)}」；不要每句话重复称呼。只使用中性称呼，不从昵称推断性别。`);
  }
  return sections.length ? ["## 必要运行上下文", ...sections].join("\n") : "";
}
