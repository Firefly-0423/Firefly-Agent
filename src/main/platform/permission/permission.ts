// 本地权限闸门：当前档位的持有与落盘、工具调用的放行判定、以及「每次审批」的卡片往返。
import { app, BrowserWindow, ipcMain } from "electron";
import { createIpcScope, type IpcScope } from "../../base/ipc/ipc-scope";
import * as fs from "fs";
import * as path from "path";
import { IPC } from "../../../shared/ipc-channels";
import { createAbortError } from "../../base/utils/abort-utils";
import { logger, LogTag } from "../../base/logging/logger";
import { policyFor, policyForTool, stricterVerdict, type AgentFileAccessLevel, type ToolRiskLevel } from "./permission-policy";
import { toastEvents } from "../interaction/toast-events";
import type { ApprovalOrigin, ApprovalRequest, ApprovalSettleReason, ApprovalSettledPayload } from "../../../shared/permission-approval";

export { policyFor, type AgentFileAccessLevel, type ToolRiskLevel };
// 审批载荷只在 shared 里声明一次，主进程、preload、渲染端共用。
export type { ApprovalRequest, ApprovalSettledPayload, ApprovalSettleReason };

const TAG = "[Permission]";

export const ACCESS_LEVEL_LABEL: Record<AgentFileAccessLevel, string> = {
  "read-only": "只读",
  "per-action": "每次审批",
  "full": "完全访问",
};

export const DEFAULT_ACCESS_LEVEL: AgentFileAccessLevel = "read-only";

function isValidLevel(value: unknown): value is AgentFileAccessLevel {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ACCESS_LEVEL_LABEL, value);
}

/** 将落盘或外部传入的档位值归一化为受支持的三档之一；旧档位与非法值回落到默认档位。 */
export function normalizeAccessLevel(value: unknown): AgentFileAccessLevel {
  return isValidLevel(value) ? value : DEFAULT_ACCESS_LEVEL;
}

// ── 档位：内存值 + userData 下的 JSON 文件 ──────────────────

let activeLevel: AgentFileAccessLevel = DEFAULT_ACCESS_LEVEL;
let persistLevelToDisk = true;

export function getCurrentLevel(): AgentFileAccessLevel {
  return activeLevel;
}

export function isPermissionPersistenceEnabled(): boolean {
  return persistLevelToDisk;
}

/**
 * CLI 会话专用：强制以内存会话态运行（默认 read-only），
 * 本次进程内任何档位调整仅对当前 CLI 会话生效，绝不读取或覆写桌面保存的 agent-permission.json。
 */
export function enterSessionOnlyPermissionMode(initialLevel: AgentFileAccessLevel = DEFAULT_ACCESS_LEVEL): void {
  persistLevelToDisk = false;
  activeLevel = normalizeAccessLevel(initialLevel);
}

/** 恢复磁盘持久化模式（仅供测试清理或桌面恢复默认行为使用）。 */
export function restoreDiskPermissionMode(): void {
  persistLevelToDisk = true;
}

const levelFilePath = () => path.join(app.getPath("userData"), "agent-permission.json");

function writeLevelFile(level: AgentFileAccessLevel): void {
  if (!persistLevelToDisk) return;
  try {
    const target = levelFilePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ level }, null, 2), "utf8");
  } catch (err) {
    console.error(TAG, "写入档位文件失败:", err);
  }
}

export function setCurrentLevel(level: AgentFileAccessLevel): void {
  if (activeLevel === level) return;
  logger.info(LogTag.Permission, "切换档位:", activeLevel, "→", level);
  activeLevel = level;
  writeLevelFile(level);
}

/** 启动时读回上次的档位；文件缺失、旧档位或内容不合法时回落到默认档位。需在 app ready 之后调用。 */
export function initPermissionFromDisk(): void {
  try {
    const source = levelFilePath();
    if (!fs.existsSync(source)) {
      activeLevel = DEFAULT_ACCESS_LEVEL;
      logger.info(LogTag.Permission, "没有已保存的档位，沿用默认 read-only");
      return;
    }
    const saved = JSON.parse(fs.readFileSync(source, "utf8")) as { level?: unknown } | null;
    const candidate = saved?.level;
    if (!isValidLevel(candidate)) {
      activeLevel = DEFAULT_ACCESS_LEVEL;
      console.warn(TAG, "已保存的档位无法识别，回落到默认 read-only");
      return;
    }
    activeLevel = candidate;
    logger.info(LogTag.Permission, "loaded level from disk:", activeLevel);
  } catch (err) {
    activeLevel = DEFAULT_ACCESS_LEVEL;
    console.error(TAG, "读取档位文件失败:", err);
  }
}

// ── 审批往返（per-action 档位） ─────────────────────────────
// 请求广播给所有窗口，由渲染端弹卡片；用户的回答经 IPC 回到这里。
// 没有超时：只有用户回答、所属 run 被取消、或调用方的 signal 触发才会结算。
// 渲染端可能还没就绪，所以未结算期间每 10 秒原样重播一次（渲染端按 id 覆盖，无副作用）。
// 每一次结算都会广播 SETTLED，渲染端据此撤掉卡片。

const REPLAY_EVERY_MS = 10_000;

interface DesktopWriteStop {
  sessionId: string;
  isCurrent: (senderId?: number) => boolean;
  stop: () => void;
}

export interface HeadlessApprovalTransport {
  onRequest(card: ApprovalRequest): void;
  onSettled(payload: ApprovalSettledPayload): void;
}

interface Waiter {
  desktopStop?: DesktopWriteStop;
  grant: (allowed: boolean) => void;
  fail: (err: Error) => void;
  ticker?: NodeJS.Timeout;
  runId?: string;
  /** 下发时的原请求，供 toast“查看审批”按 id 现场核实 */
  request: ApprovalRequest;
  unhook?: () => void;
}

const waiters = new Map<string, Waiter>();
let requestSeq = 0;
let headlessApprovalTransport: HeadlessApprovalTransport | null = null;

/**
 * 无窗口 CLI 宿主注册真实审批回调通道，不伪造桌面 IPC 或窗口。
 * 返回清理函数；仅撤销当前已注册的同一 transport。
 */
export function registerHeadlessApprovalTransport(transport: HeadlessApprovalTransport | null): () => void {
  headlessApprovalTransport = transport;
  return () => {
    if (headlessApprovalTransport === transport) headlessApprovalTransport = null;
  };
}

// 通道常量必须直接写在 send 调用处，IPC 契约扫描才能认出这是主进程外发。
function showCard(card: ApprovalRequest): void {
  if (headlessApprovalTransport) {
    headlessApprovalTransport.onRequest(card);
    return;
  }
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.PERMISSION_APPROVAL_REQUEST, card);
}

function dropCard(settled: ApprovalSettledPayload): void {
  if (headlessApprovalTransport) {
    headlessApprovalTransport.onSettled(settled);
    return;
  }
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.PERMISSION_APPROVAL_SETTLED, settled);
}

/** 所有路径先停重播、出表、撤监听。桌面停止先拒绝再通知，普通结算仍先通知再回调。 */
function closeWaiter(id: string, reason: ApprovalSettleReason, finish: (w: Waiter) => void, rejectAndStop?: () => void): void {
  const w = waiters.get(id);
  if (w === undefined) return;
  if (w.ticker) clearInterval(w.ticker);
  waiters.delete(id);
  w.unhook?.();
  // Only desktop rejection stops the run. Claim and detach first so abort cannot settle it twice.
  // Resolve this denial before any fallible notification; ordinary settlement order is unchanged.
  const notify = () => {
    const settled: ApprovalSettledPayload = { id, runId: w.runId, reason };
    dropCard(settled);
    if (!headlessApprovalTransport) toastEvents.publishApprovalSettled({ id, runId: w.runId, reason });
  };
  if (rejectAndStop) {
    try { rejectAndStop(); }
    finally {
      finish(w);
      notify();
    }
    return;
  }
  notify();
  finish(w);
}

const rejectAsCancelled = (w: Waiter): void => w.fail(createAbortError());

/** 发起一次审批并等待结果；无超时，用户回答或取消前一直挂起。 */
export function requestApproval(request: Omit<ApprovalRequest, "id" | "canRejectAndStop">, signal?: AbortSignal, desktopStop?: DesktopWriteStop): Promise<boolean> {
  return new Promise<boolean>((grant, fail) => {
    if (signal?.aborted) {
      fail(createAbortError());
      return;
    }
    requestSeq += 1;
    const id = `approve-${requestSeq}-${Date.now()}`;
    const card: ApprovalRequest = { id, ...request };
    // This flag is output only. A forwarded card or model/Skill arguments cannot opt in.
    delete card.canRejectAndStop;
    if (desktopStop && card.toolId === "write_file" && card.risk === "fs-write" && card.runId && card.toolCallId
      && !card.agentId && !card.childRunId && !card.declaredBy) card.canRejectAndStop = true;
    logger.info(LogTag.Permission, "下发审批请求:", id, request.toolId);

    // 应用正在退出、没有窗口且未挂载无窗口审批通道时，直接视为拒绝
    if (!headlessApprovalTransport && BrowserWindow.getAllWindows().length === 0) {
      console.warn(TAG, "当前没有窗口，审批按拒绝处理");
      grant(false);
      return;
    }

    const ticker = headlessApprovalTransport ? undefined : setInterval(() => showCard(card), REPLAY_EVERY_MS);
    if (ticker && typeof ticker.unref === "function") ticker.unref();

    const onAbort = (): void => closeWaiter(id, "cancelled", rejectAsCancelled);
    const waiter: Waiter = { grant, fail, ticker, desktopStop, runId: request.runId, request: card };
    if (signal) waiter.unhook = () => signal.removeEventListener("abort", onAbort);
    waiters.set(id, waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    showCard(card);
    if (!headlessApprovalTransport) {
      // 只通知一次；之后的重播由 toast 侧去重
      const { toolId, toolName, runId, agentId, childRunId } = request;
      toastEvents.publishApprovalPending({
        id,
        toolId,
        toolName,
        runId,
        ...(agentId !== undefined ? { agentId } : {}),
        ...(childRunId !== undefined ? { childRunId } : {}),
      });
    }
  });
}

/** 按审批 id 取仍在等待的原请求；已结算、已取消或未知的 id 返回 undefined。 */
export function getPendingApproval(id: string): ApprovalRequest | undefined {
  return waiters.get(id)?.request;
}

/** 回答一次仍在等待的审批；已结算或未知的 id 返回 false，不结算任何东西。 */
export function answerApproval(id: string, allowed: boolean): boolean {
  if (!waiters.has(id)) return false;
  logger.info(LogTag.Permission, "审批回传:", id, allowed ? "同意" : "拒绝");
  closeWaiter(id, "answered", (w) => w.grant(Boolean(allowed)));
  return true;
}

/** 取消某个 run 名下全部未决审批（每条都会广播 SETTLED）。 */
export function cancelPendingApprovalsForRun(runId: string): void {
  const owned = [...waiters.entries()].filter(([, w]) => w.runId === runId);
  for (const [id] of owned) {
    closeWaiter(id, "cancelled", rejectAsCancelled);
    logger.info(LogTag.Permission, "已取消未决审批:", id, "runId=", runId);
  }
}

// ── IPC ────────────────────────────────────────────────────

export function registerPermissionIpc(ipcOption?: IpcScope): void {
  const scope = ipcOption ?? createIpcScope(ipcMain);

  scope.handle(IPC.PERMISSION_GET_LEVEL, () => ({ level: activeLevel }));

  scope.handle(IPC.PERMISSION_SET_LEVEL, (_event, requested: AgentFileAccessLevel) => {
    if (!isValidLevel(requested)) {
      return { ok: false, error: "无效的档位: " + String(requested) };
    }
    setCurrentLevel(requested);
    return { ok: true, level: activeLevel };
  });

  scope.handle(IPC.PERMISSION_APPROVAL_RESOLVE, (event, answer: { id: string; allowed: boolean } | import("../../../shared/permission-approval").RejectAndStopRequest) => {
    if (!answer || typeof answer !== "object") return { ok: false };
    if ("intent" in answer) {
      const waiter = waiters.get(answer.id);
      const owner = waiter?.desktopStop;
      if (answer.intent !== "reject-and-stop" || "allowed" in answer || !waiter?.request.canRejectAndStop || !owner
        || !event?.senderFrame || event.senderFrame !== event.sender?.mainFrame
        || answer.sessionId !== owner.sessionId || answer.runId !== waiter.runId
        || answer.toolCallId !== waiter.request.toolCallId || !owner.isCurrent(event.sender.id)) return { ok: false };
      closeWaiter(answer.id, "answered", w => w.grant(false), owner.stop);
      return { ok: true, summary: "write-file" };
    }
    // A misplaced stop discriminator must never be coerced into an allow.
    if ((answer.allowed as unknown) === "reject-and-stop") return { ok: false };
    if (answerApproval(answer?.id, Boolean(answer?.allowed))) return { ok: true };
    console.warn(TAG, "收到未知审批的回传:", answer?.id);
    return { ok: false };
  });

  logger.info(LogTag.Permission, "IPC handlers registered");
}

// ── 判定入口 ────────────────────────────────────────────────

export interface PermissionCheckInput {
  desktopStop?: DesktopWriteStop;
  signal?: AbortSignal;
  /** 工具调用 / 子 agent 归属，原样带到审批卡片上。 */
  origin?: ApprovalOrigin;
  /** 审批挂在这个 runId 下，run 取消时一并清理。 */
  runId?: string;
  /** 会话创建时记录的档位快照，只会让结果更严。 */
  level?: AgentFileAccessLevel;
  risk: ToolRiskLevel;
  risks?: readonly ToolRiskLevel[];
  isPlugin?: boolean;
  declaredBy?: string;
  approvalTarget?: string;
  args: Record<string, unknown>;
  toolDescription: string;
  toolName: string;
  toolId: string;
}

export interface PermissionCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * 按「当前档位」与「会话快照档位」的交集判定一次工具调用：
 * allow 直接放行，ask 走审批，deny 拒绝并给出原因。
 * 会话快照只能收紧，不能放宽全局档位。
 */
export async function checkPermission(input: PermissionCheckInput): Promise<PermissionCheckResult> {
  const { signal, risk } = input;
  if (signal?.aborted) throw createAbortError();
  const target = { risk, risks: input.risks, isPlugin: input.isPlugin };
  const global = activeLevel;
  const verdict = stricterVerdict(policyForTool(global, target), policyForTool(input.level ?? global, target));
  const riskLabel = input.risks?.length ? input.risks.join(",") : risk;
  logger.info(LogTag.Permission, "checkPermission:", input.toolId, "risk=" + riskLabel, "level=" + global, "→", verdict);

  if (verdict === "allow") return { allowed: true };
  if (verdict === "deny") {
    return {
      allowed: false,
      reason: `当前档位「${ACCESS_LEVEL_LABEL[global]}」不允许此操作（risk=${riskLabel}）。请到设置 → 流萤 → 本地文件权限提升档位。`,
    };
  }

  const { toolId, toolName, toolDescription, args, runId } = input;
  const approved = await requestApproval({
    toolId,
    toolName,
    toolDescription,
    args,
    risk,
    ...(input.risks?.length ? { risks: [...input.risks] } : {}),
    ...(input.declaredBy ? { declaredBy: input.declaredBy } : {}),
    ...(input.approvalTarget ? { approvalTarget: input.approvalTarget } : {}),
    runId,
    ...input.origin,
  }, signal, input.desktopStop);
  if (signal?.aborted) throw createAbortError();
  if (!approved) return { allowed: false, reason: "用户拒绝了此次操作。" };

  // 等待期间档位可能被收紧，已批准的审批不能把它放回去
  const nowGlobal = activeLevel;
  if (policyForTool(nowGlobal, target) === "deny" || policyForTool(input.level ?? nowGlobal, target) === "deny") {
    return { allowed: false, reason: "等待审批期间权限已收紧，此次操作未执行。" };
  }
  return { allowed: true };
}
