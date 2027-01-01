import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { readPermissionGeneration } from "../../base/status/observed-permission-generation";
import type { ConversationWorkspaceBinding, PlanningDispatchIntent } from "../../../shared/chat-types";
import path from "node:path";
import { protectedFilePolicy } from "./protected-file-targets";
import type { WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
import { policyForTool } from "../../platform/permission/permission-policy";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

export type PlanStateName = "NORMAL" | "PLAN_DISCUSSING" | "PLAN_REVIEW" | "EXECUTING";
/** In-process identity of one pending review; the plan filename alone is not an approval. */
type PlanReview = Readonly<{ planPath: string }>;
type PlanPreview = Readonly<{ review: PlanReview; content: string }>;
interface PlanSessionState {
  userPlanning?: boolean;
  userPlanGeneration?: { generation:string; permissionGeneration:string };
  enteredAt: number;
  authority?: WorkspaceRunAuthority|null;
  planPath: string;
  planWrittenThisRun: boolean;
  state: PlanStateName;
  review?: PlanReview;
  preview?: PlanPreview;
  approved?: PlanPreview;
}
type PlanStateBroadcaster = (conversationId: string, state: PlanStateName) => void;
const conversations = new Map<string, PlanSessionState>();
let fallbackRoot: string | null = null;
let notifyState: PlanStateBroadcaster | null = null;

export function initPlanPaths(userDataRoot: string): void { fallbackRoot = userDataRoot; }
export function initPlanStateBroadcaster(broadcaster: PlanStateBroadcaster | null): void { notifyState = broadcaster; }

function broadcastState(conversationId: string, state: PlanStateName): void {
  try { notifyState?.(conversationId, state); } catch { /* 通知失败不回滚已完成的切换。 */ }
}
function normalizedPath(...segments: string[]): string { return segments.join("/").replace(/\\/g, "/").replace(/\/+/g, "/"); }
function planFileName(at = new Date()): string {
  const pair = (value: number) => String(value).padStart(2, "0");
  const date = [at.getFullYear(), pair(at.getMonth() + 1), pair(at.getDate())].join("");
  const time = [pair(at.getHours()), pair(at.getMinutes()), pair(at.getSeconds())].join("");
  return `plan-${date}-${time}.md`;
}
export function buildWorkspacePlanPath(workspaceRoot: string): string {
  return normalizedPath(workspaceRoot.replace(/[\\/]$/, ""), ".firefly/docs", planFileName());
}
function fallbackPlanPath(conversationId: string): string {
  const root = fallbackRoot ?? "";
  return root ? normalizedPath(root, "plans", conversationId, "plan.md") : normalizedPath("plans", conversationId, "plan.md");
}
export function getPlanPath(conversationId: string): string { return conversations.get(conversationId)?.planPath || fallbackPlanPath(conversationId); }
export function getPlanState(conversationId: string): PlanStateName { return conversations.get(conversationId)?.state ?? "NORMAL"; }
export function isUserPlanning(id: string): boolean {
  const session = conversations.get(id);
  return session?.state === "PLAN_DISCUSSING" && session.userPlanning === true;
}
export function markUserPlanning(id: string): void {
  const session = conversations.get(id);
  if (session?.state !== "PLAN_DISCUSSING") return;
  session.userPlanning = true;
  const permission = readPermissionGeneration();
  session.userPlanGeneration = permission ? { generation:randomUUID(), permissionGeneration:permission.id } : undefined;
}
/** The persisted fields describe only the exact currently admitted discussion. Cold startup has no generation. */
export function capturePlanningDispatchIntent(conversationId:string,binding:ConversationWorkspaceBinding|undefined,authority?:WorkspaceRunAuthority|null):PlanningDispatchIntent|undefined {
  const state=conversations.get(conversationId), current=state?.userPlanGeneration;
  if(state?.state!=="PLAN_DISCUSSING"||!state.userPlanning||!current||!binding?.bindingId
    ||current.permissionGeneration!==readPermissionGeneration()?.id)return;
  try { assertPlanForRun(conversationId,authority); }
  catch {return;}
  return {sessionId:conversationId,bindingId:binding.bindingId,...current};
}
export function samePlanningDispatchIntent(a:PlanningDispatchIntent|undefined,b:PlanningDispatchIntent|undefined):boolean {
  return !!a&&!!b&&a.sessionId===b.sessionId&&a.bindingId===b.bindingId&&a.generation===b.generation
    &&a.permissionGeneration===b.permissionGeneration;
}
export function isInPlanDiscussion(conversationId: string): boolean {
  const phase = getPlanState(conversationId);
  return phase === "PLAN_DISCUSSING" || phase === "PLAN_REVIEW";
}
export function isPlanReadOnly(conversationId: string): boolean { return isInPlanDiscussion(conversationId); }
export function isToolAllowedInPlan(definition: ToolDefinition): boolean {
  const risk = definition.risk ?? "safe";
  return risk !== "shell" && policyForTool("read-only", { risk, risks: definition.risks, isPlugin: Boolean(definition.pluginMeta) }) === "allow";
}

function ensureSession(conversationId: string): PlanSessionState {
  const present = conversations.get(conversationId);
  if (present) return present;
  const created: PlanSessionState = { state: "NORMAL", planWrittenThisRun: false, planPath: "", enteredAt: Date.now() };
  conversations.set(conversationId, created);
  return created;
}

export function enterPlanDiscussing(conversationId: string, workspaceRoot?: string, authority?:WorkspaceRunAuthority|null): { ok: boolean; reason?: string } {
  if(authority!==undefined&&(!authority?.binding.bindingId||!authority.directoryCurrent()||authority.binding.workspaceRoot!==workspaceRoot))
    return {ok:false,reason:"PLAN_WORKSPACE_NOT_CURRENT"};
  const session = ensureSession(conversationId);
  switch (session.state) {
    case "PLAN_DISCUSSING": return { ok: false, reason: "已在计划模式中" };
    case "PLAN_REVIEW": return { ok: false, reason: "计划待审批，等待用户决定" };
    case "EXECUTING": return { ok: false, reason: "计划执行中，不可进入计划模式" };
  }
  session.state = "PLAN_DISCUSSING";
  session.userPlanning = false;
  session.userPlanGeneration=undefined;
  session.authority=authority;
  session.planWrittenThisRun = false;
  session.planPath = workspaceRoot ? buildWorkspacePlanPath(workspaceRoot) : fallbackPlanPath(conversationId);
  session.enteredAt = Date.now();
  broadcastState(conversationId, session.state);
  return { ok: true };
}
/** A plan retains the admitted original cell, never a later grant with the same spelling. */
export function assertPlanForRun(conversationId:string,authority?:WorkspaceRunAuthority|null):void {
  const session=conversations.get(conversationId);
  if(!session||session.state==="NORMAL")return;
  if(session.authority===undefined&&authority===undefined)return;
  if(!session.authority?.binding.bindingId||!authority?.binding.bindingId||
    session.authority.binding.bindingId!==authority.binding.bindingId||
    !session.authority.directoryCurrent()||!authority.directoryCurrent())throw Error("PLAN_WORKSPACE_NOT_CURRENT");
}
/** The Main-owned preview/approval and write sites consume the previously admitted cell. */
export function assertPlanTarget(conversationId:string,target:string):void {
  const authority=conversations.get(conversationId)?.authority;
  if(authority===undefined)return;
  if(!authority?.directoryCurrent()||!authority.binding.bindingId)throw Error("PLAN_WORKSPACE_NOT_CURRENT");
  const root=authority.binding.workspaceRoot,absolute=path.resolve(target),relative=path.relative(root,absolute);
  if(!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative)||protectedFilePolicy()(absolute))
    throw Error("PLAN_TARGET_DENIED");
  let ancestor=root;
  for(const segment of relative.split(path.sep)){
    ancestor=path.join(ancestor,segment);
    try{
      const stat=fs.lstatSync(ancestor);
      if(stat.isSymbolicLink()||(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1)))throw Error("PLAN_TARGET_DENIED");
      if(path.resolve(fs.realpathSync(ancestor))!==path.resolve(ancestor))throw Error("PLAN_TARGET_DENIED");
    }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  }
}
export function markPlanWritten(conversationId: string): void { ensureSession(conversationId).planWrittenThisRun = true; }
export function hasPlanWrittenThisRun(conversationId: string): boolean { return conversations.get(conversationId)?.planWrittenThisRun ?? false; }
export function moveToReview(conversationId: string): boolean {
  const session = conversations.get(conversationId);
  if (!session || session.state !== "PLAN_DISCUSSING" || !session.planWrittenThisRun) return false;
  session.state = "PLAN_REVIEW";
  session.planWrittenThisRun = false;
  session.review = Object.freeze({ planPath: session.planPath });
  broadcastState(conversationId, session.state);
  return true;
}
export function getPlanReview(conversationId: string): PlanReview | undefined {
  return conversations.get(conversationId)?.review;
}
export function recordPlanPreview(conversationId: string, review: PlanReview | undefined, content: string): PlanPreview | undefined {
  const session = conversations.get(conversationId);
  if (!review || session?.review !== review || !content.trim()) return undefined;
  const preview = Object.freeze({ review, content });
  session.preview = preview;
  return preview;
}
export function supplementPlan(conversationId: string, expectedReview?: PlanReview): boolean {
  const session = conversations.get(conversationId);
  if (!session?.review || (expectedReview && session.review !== expectedReview)) return false;
  session.review = undefined;
  session.preview = undefined;
  session.state = "PLAN_DISCUSSING";
  broadcastState(conversationId, session.state);
  return true;
}
export function approvePlan(conversationId: string, preview: PlanPreview | undefined, currentContent: string): boolean {
  const session = conversations.get(conversationId);
  if (!preview || session?.preview !== preview || session.review !== preview.review || currentContent !== preview.content) return false;
  session.approved = preview;
  session.review = undefined;
  session.preview = undefined;
  session.state = "EXECUTING";
  broadcastState(conversationId, session.state);
  return true;
}
export function getApprovedPlan(conversationId: string): PlanPreview | undefined {
  return conversations.get(conversationId)?.approved;
}
/** An ordinary edit while execution was waiting means the new text must be reviewed separately. */
export function reopenChangedPlan(conversationId: string, expected: PlanPreview | undefined, currentContent: string | undefined): boolean {
  const session = conversations.get(conversationId);
  if (!session || session.state !== "EXECUTING" || session.approved !== expected) return false;
  session.approved = undefined;
  session.state = "PLAN_DISCUSSING";
  session.planWrittenThisRun = Boolean(currentContent?.trim());
  broadcastState(conversationId, session.state);
  return true;
}
export function exitPlanMode(conversationId: string): void {
  const session = conversations.get(conversationId);
  if (!session) return;
  session.state = "NORMAL";
  session.planWrittenThisRun = false;
  session.review = undefined;
  session.preview = undefined;
  session.approved = undefined;
  broadcastState(conversationId, session.state);
}
export function completeExecution(conversationId: string): string | undefined {
  const session = conversations.get(conversationId);
  if (!session || session.state !== "EXECUTING") return undefined;
  session.state = "NORMAL";
  session.planWrittenThisRun = false;
  session.approved = undefined;
  broadcastState(conversationId, session.state);
  return session.planPath;
}
export function resetPlanSessionsForTest(): void { conversations.clear(); fallbackRoot = null; notifyState = null; }
