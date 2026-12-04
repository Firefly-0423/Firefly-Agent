import { IPC } from "../../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../../base/ipc/ipc-scope";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import * as executionSpec from "./execution-spec";
import type { SchedulerEngine } from "./scheduler-engine";
import type { NewScheduledTaskInput, ScheduledTask, ScheduledTaskPatch, SchedulerIpcResult } from "../../platform/schedule/schedule-types";

type SchedulerStoreLike = {
  getHistory(taskId: string, limit?: number): unknown[];
  getTasks(): ScheduledTask[];
  addTask(input: NewScheduledTaskInput): unknown;
  updateTask(id: string, patch: ScheduledTaskPatch): unknown;
  toggleTask(id: string, enabled: boolean): unknown;
  deleteTask(id: string): boolean;
};

export type SchedulerToolInfo = {
  id: string;
  name: string;
  description: string;
  risk: string;
  enabled: boolean;
};

/** 给渲染层看的任务视图，去掉授权指纹、执行代次和用户授权位这类宿主内部字段 */
export type RendererScheduledTask = Omit<ScheduledTask, "approvalFingerprint" | "executionGeneration" | "pluginUserEnabled"> & {
  /** Plugin-owned tasks only: whether the owning plugin runs now, in the legacy or the v2 host. */
  pluginRunnable?: boolean;
};

/**
 * 渲染层投影。插件任务的 enabled 显示为有效授权状态，
 * 与引擎判断是否运行时采用同一口径。
 */
export function projectTaskForRenderer(task: ScheduledTask, canRunTask?: (task: ScheduledTask) => boolean): RendererScheduledTask {
  const { approvalFingerprint: _fingerprint, executionGeneration: _generation, pluginUserEnabled: _userEnabled, ...visible } = task;
  if (!task.ownerPluginId) return visible;
  return {
    ...visible,
    enabled: executionSpec.isPluginTaskEffectivelyEnabled(task),
    ...(canRunTask ? { pluginRunnable: canRunTask(task) } : {}),
  };
}

/**
 * Checks a plugin task as it would be saved. Throws to refuse; the app wiring supplies it so this module
 * does not need to know which plugin host owns the task.
 */
export type PluginTaskEnableGuard = (task: ScheduledTask) => void;

let registered = false;

function describeTool(tool: ToolDefinition): SchedulerToolInfo {
  return {
    id: tool.id,
    name: tool.name,
    description: tool.description,
    enabled: tool.enabled,
    risk: tool.risk ?? "safe",
  };
}

function succeed<T>(value: T): SchedulerIpcResult<T> {
  return { ok: true, value };
}

function failure(err: unknown): SchedulerIpcResult {
  const { reason } = (err ?? {}) as { reason?: unknown };
  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

const FORGED_HOST_FIELDS = new Set([
  "id",
  "ownerPluginId",
  "pluginUserEnabled",
  "approvalFingerprint",
  "executionGeneration",
  "workspaceGrant",
  "grantId",
  "grantGeneration",
  "createdAt",
  "updatedAt",
  "lastFiredAt",
  "nextFireAt",
]);

function assertNoForgedHostFields(candidate: unknown): Record<string, unknown> {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Invalid scheduler payload");
  }
  const record = candidate as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORGED_HOST_FIELDS.has(key)) {
      throw new Error(`Host-managed task field "${key}" is not allowed`);
    }
  }
  return record;
}

function pickUserEditableAddInput(raw: Record<string, unknown>): NewScheduledTaskInput {
  return {
    ...(raw.title !== undefined ? { title: raw.title as string } : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt as string } : {}),
    ...(raw.schedule !== undefined ? { schedule: raw.schedule as NewScheduledTaskInput["schedule"] } : {}),
    ...(raw.mode !== undefined ? { mode: raw.mode as NewScheduledTaskInput["mode"] } : {}),
    ...(raw.toolMode !== undefined ? { toolMode: raw.toolMode as NewScheduledTaskInput["toolMode"] } : {}),
    ...(raw.allowedToolIds !== undefined ? { allowedToolIds: raw.allowedToolIds as string[] } : {}),
    ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}),
  } as NewScheduledTaskInput;
}

function pickUserEditablePatch(raw: Record<string, unknown>): ScheduledTaskPatch {
  return {
    ...(raw.title !== undefined ? { title: raw.title as string } : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt as string } : {}),
    ...(raw.schedule !== undefined ? { schedule: raw.schedule as ScheduledTaskPatch["schedule"] } : {}),
    ...(raw.mode !== undefined ? { mode: raw.mode as ScheduledTaskPatch["mode"] } : {}),
    ...(raw.toolMode !== undefined ? { toolMode: raw.toolMode as ScheduledTaskPatch["toolMode"] } : {}),
    ...(raw.allowedToolIds !== undefined ? { allowedToolIds: raw.allowedToolIds as string[] } : {}),
    ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}),
  };
}

function pluginEnablePatch(patch: ScheduledTaskPatch): ScheduledTaskPatch {
  const { enabled, ...rest } = patch;
  return typeof enabled === "boolean" ? { ...rest, pluginUserEnabled: enabled } : rest;
}

/** 注册调度相关 IPC；整个进程只注册一次，重复调用直接返回 */
export function registerSchedulerIpc(
  store: SchedulerStoreLike,
  engine: SchedulerEngine,
  getTools: () => ToolDefinition[],
  ipcOption?: IpcScope,
  guardPluginTaskEnable?: PluginTaskEnableGuard,
  canRunTask?: (task: ScheduledTask) => boolean,
): void {
  if (registered) return;
  registered = true;
  const ipc = ipcOption ?? createIpcScope();

  ipc.handle(IPC.SCHEDULER_LIST, () => {
    try {
      return succeed(store.getTasks().map((task) => projectTaskForRenderer(task, canRunTask)));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_ADD, (_event, input: NewScheduledTaskInput) => {
    try {
      const sanitized = pickUserEditableAddInput(assertNoForgedHostFields(input));
      return succeed(store.addTask(sanitized));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_UPDATE, (_event, id: string, patch: ScheduledTaskPatch) => {
    try {
      const sanitized = pickUserEditablePatch(assertNoForgedHostFields(patch));
      const current = store.getTasks().find((t) => t.id === id);
      // The renderer sends the editor's switch as `enabled`; for a plugin task it is the user's
      // authorization, which only the main process turns into pluginUserEnabled and a fingerprint.
      const userPatch = current?.ownerPluginId ? pluginEnablePatch(sanitized) : sanitized;
      // 插件任务保存时按新规格重算授权指纹，并剔除宿主固定的字段
      const effective = current?.ownerPluginId ? executionSpec.authorizePluginTaskUpdatePatch(current, userPatch) : userPatch;
      // A plugin task that stays enabled must still be allowed to run unattended after the edit.
      if (current?.ownerPluginId && guardPluginTaskEnable
        && (effective.pluginUserEnabled ?? current.pluginUserEnabled) === true) {
        guardPluginTaskEnable({ ...current, ...effective } as ScheduledTask);
      }
      return succeed(store.updateTask(id, effective));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_DELETE, (_event, id: string) => {
    try {
      return succeed(store.deleteTask(id));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_TOGGLE, (_event, id: string, enabled: boolean) => {
    try {
      if (typeof enabled !== "boolean") {
        throw new Error("Invalid toggle flag");
      }
      const task = store.getTasks().find((t) => t.id === id);
      // 用户任务直接改 enabled，插件任务改授权位并按当前规格写指纹
      const patch = task?.ownerPluginId ? executionSpec.pluginTaskTogglePatch(task, enabled) : { enabled };
      if (task?.ownerPluginId && enabled) guardPluginTaskEnable?.(task);
      return succeed(store.updateTask(id, patch));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_GET_HISTORY, (_event, taskId: string, limit?: number) => {
    try {
      return succeed(store.getHistory(taskId, limit));
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_FIRE_NOW, async (_event, id: string) => {
    try {
      const outcome = await engine.fireNow(id);
      if (!outcome.ok) return { ok: false, reason: outcome.reason };
      return succeed(true);
    } catch (err) {
      return failure(err);
    }
  });

  ipc.handle(IPC.SCHEDULER_GET_TOOLS, () => succeed(getTools().map(describeTool)));
}
