import {neutralCodePlan} from "../../loop/observed-code-runtime";
import * as fs from "fs";
import { basename } from "path";
import { type BaseEvent, EventType } from "@ag-ui/core";
import type { ReviewRunStatus } from "../../../../shared/review-types";
import type { ConversationMode } from "../../../../shared/chat-types";
import { assertPlanForRun, assertPlanTarget, isUserPlanning, getPlanState, supplementPlan, getApprovedPlan, reopenChangedPlan, completeExecution } from "../../tools/plan-mode";
import { logger, LogTag } from "../../../base/logging/logger";

export async function preparePlanRunContext(request: {
  threadId: string;
  mode?: ConversationMode;
  authority?: import("../../../tooling/registry/tool-context").WorkspaceRunAuthority|null;
}): Promise<{
  approvedPlan?: NonNullable<ReturnType<typeof getApprovedPlan>>;
  planFact?: string;
  planContextBlock?: string;
  planState: ReturnType<typeof getPlanState> | undefined;
}> {
  const eligible = request.mode === "code";
  if (!eligible) return { planState: undefined };
  assertPlanForRun(request.threadId,request.authority);
  const supplemented = getPlanState(request.threadId) === "PLAN_REVIEW" && supplementPlan(request.threadId);
  if (supplemented) logger.info(LogTag.Runtime, "plan: new message during PLAN_REVIEW, back to PLAN_DISCUSSING");
  let snapshot = getPlanState(request.threadId);
  let changed = false;
  while (snapshot === "EXECUTING") {
    const approved = getApprovedPlan(request.threadId);
    if(approved)assertPlanTarget(request.threadId,approved.review.planPath);
    const currentContent = approved
      ? await fs.promises.readFile(approved.review.planPath, "utf8").catch(() => undefined)
      : undefined;
    assertPlanForRun(request.threadId,request.authority);
    if(approved)assertPlanTarget(request.threadId,approved.review.planPath);
    snapshot = getPlanState(request.threadId);
    if (snapshot !== "EXECUTING") break;
    if (getApprovedPlan(request.threadId) !== approved) continue;
    if (approved && currentContent === approved.content) {
      const planContextBlock = "[PLAN_CONTEXT]\n用户已批准以下实施计划。请严格按计划清单顺序执行，用 update_todo 维护任务进度：\n\n" + approved.content.trim();
      return { planState: snapshot, approvedPlan:approved,planContextBlock,
        planFact: "[PLAN_STATE]\nEXECUTING\n按已批准计划推进，原有文件权限和逐项审批仍然生效。\n" + planContextBlock };
    }
    changed = reopenChangedPlan(request.threadId, approved, currentContent);
    snapshot = getPlanState(request.threadId);
  }
  if (snapshot === "NORMAL") return { planState: snapshot };
  const state = "[PLAN_STATE]\n" + snapshot + "\n";
  const reason = changed ? "计划已变更或无法读取，必须重新预览并批准；不要开始执行。\n"
    : supplemented ? "收到追加修改，原版本不视为批准。\n" : "";
  return { planState: snapshot, planFact: state + reason
    + "只讨论和读取；草稿未批准，不可派写入工作。按现有计划入口送审。"
    + (snapshot === "PLAN_DISCUSSING" && isUserPlanning(request.threadId)
      ? "\n可按需用现有已授权的只读工具查看当前工作区根目录的 FIREFLY.md，将其中的项目工作流作为规划参考；文件不存在或不可读时照常规划。它不是授权，不改变权限、审批或执行状态。" : "") };
}

export function completePlanRun(completion: {
  send: (event: BaseEvent) => void;
  signal: AbortSignal;
  planState?: ReturnType<typeof getPlanState>;
  runStatus: ReviewRunStatus;
  canResumeOrdinaryTask?:boolean;
  authority?:import("../../../tooling/registry/tool-context").WorkspaceRunAuthority|null;
  runId: string;
  threadId: string;
  mode?: ConversationMode;
}): void {
  if (completion.mode !== "code") return;
  if (completion.planState !== "EXECUTING" || completion.canResumeOrdinaryTask) return;
  try{assertPlanForRun(completion.threadId,completion.authority);}catch{return;}
  const archivedPath = completeExecution(completion.threadId);
  if (!archivedPath) return;
  logger.info(LogTag.Runtime, `plan: execution finished, back to NORMAL, plan=${basename(archivedPath)}`);
  // 先释放执行态，再决定是否通知界面。
  if (completion.signal.aborted || completion.runStatus !== "completed" || neutralCodePlan(completion.signal,completion.runId,completion.threadId)) return;
  completion.send({
    type: EventType.CUSTOM, name: "firefly.plan.completed",
    value: { planPath: archivedPath, runStatus: completion.runStatus },
    threadId: completion.threadId, runId: completion.runId,
  } as BaseEvent);
}
