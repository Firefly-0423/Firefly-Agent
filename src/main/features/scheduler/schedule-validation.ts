import { parseCronExpression } from "./cron";
import type { PluginPromptMode } from "../../../shared/plugin-host-events";
import type { ScheduleConfig, SchedulerToolMode } from "../../platform/schedule/schedule-types";

export function cleanToolIds(toolIds: string[]): string[] {
  const trimmedIds = toolIds.map((v) => String(v).trim()).filter(Boolean);
  return Array.from(new Set(trimmedIds));
}

function assertClockText(clockText: string, fieldLabel: string): void {
  const digits = /^(\d{2}):(\d{2})$/.exec(clockText);
  if (!digits) {
    throw new Error(`${fieldLabel}格式必须是 HH:mm`);
  }
  const hour = Number(digits[1]);
  const minute = Number(digits[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`${fieldLabel}必须是有效时间`);
  }
}

export function validateSchedule(plan: ScheduleConfig): void {
  if (!plan || typeof plan !== "object") {
    throw new Error("缺少调度配置");
  }
  switch (plan.kind) {
    case "cron":
      parseCronExpression(plan.expression, plan.timezone);
      return;
    case "daily":
      assertClockText(plan.timeOfDay, "每日时间");
      return;
    case "weekly": {
      const weekday = plan.dayOfWeek;
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
        throw new Error("星期必须是 0-6");
      }
      assertClockText(plan.timeOfDay, "每周时间");
      return;
    }
    case "interval": {
      const { every: count, unit: period } = plan;
      if (!Number.isInteger(count) || count <= 0) {
        throw new Error("间隔必须是正整数");
      }
      if (period === "minutes" && count > 1440) {
        throw new Error("分钟间隔不能超过 1440");
      }
      if (period === "hours" && count > 168) {
        throw new Error("小时间隔不能超过 168");
      }
      if (period !== "minutes" && period !== "hours") {
        throw new Error("间隔单位无效");
      }
      return;
    }
    case "once":
      if (Number.isNaN(new Date(plan.runAt).getTime())) {
        throw new Error("一次性运行时间无效");
      }
      return;
    default:
      throw new Error("未知调度类型");
  }
}

export function readToolScope(candidate: unknown): SchedulerToolMode {
  return candidate === "allow-list" ? "allow-list" : "all-enabled";
}

export function readConversationMode(candidate: unknown): PluginPromptMode | undefined {
  if (candidate === "chat" || candidate === "work" || candidate === "code") {
    return candidate;
  }
  return undefined;
}
