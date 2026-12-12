import { executeOperatorPlan, isOperatorPlan } from "./desktop-operator";
import { parseDirectControlAction, type DirectControlAction } from "../../platform/computer-use/direct-control-action";
import { getToolRunScope, type ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

export const COMPUTER_USE_DIRECT_ID = "computer_use_direct";
export interface DirectControlToolRequest {
  readonly conversationId: string;
  readonly runId: string;
  readonly mode: "work" | "code";
  readonly signal: AbortSignal;
  readonly runScope: object;
  readonly callScope: object;
  readonly previousStep?: object;
  readonly action: DirectControlAction;
}

export interface DirectControlToolPort {
  isAvailable(): boolean;
  isTrustedRun(input: DirectControlToolRequest): boolean;
  execute(input: DirectControlToolRequest): Promise<"delivered" | "not-delivered" | "unknown">;
}

const callScopes = new WeakMap<object, object>();
export function directControlCallScope(args: object): object {
  let scope = callScopes.get(args);
  if (!scope) {
    scope = Object.freeze({});
    callScopes.set(args, scope);
  }
  return scope;
}
const builtIns = new WeakMap<ToolDefinition, { port: DirectControlToolPort; execute: ToolDefinition["execute"] }>();
export function isBoundDirectControlTool(tool: ToolDefinition, port: DirectControlToolPort): boolean {
  const entry = builtIns.get(tool);
  return !!entry && entry.port === port && entry.execute === tool.execute && !tool.pluginMeta
    && tool.id === COMPUTER_USE_DIRECT_ID && tool.risk === "input-control" && tool.enabled && !tool.deprecated;
}

function blocked(): ToolExecutionError {
  return new ToolExecutionError("E_CONTROL_UNAVAILABLE", "没有向目标窗口发送操作。", "permission_denied");
}
function unknown(): ToolExecutionError {
  return new ToolExecutionError("E_CONTROL_OUTCOME_UNKNOWN", "操作是否生效未知，不要自动重试。", "runtime_safety", false, "unknown");
}

function contextAllows(
  args: Record<string, unknown>, ctx: ToolContext | undefined,
): ctx is ToolContext & { conversationId: string; runId: string; signal: AbortSignal; mode: "work" | "code" } {
  if (!ctx || ctx.caller !== "firefly" || ctx.strictWorkspacePolicy
      || (ctx.mode !== "work" && ctx.mode !== "code") || !ctx.conversationId?.trim() || !ctx.runId?.trim()
      || !ctx.signal || ctx.signal.aborted) return false;
  const call = ctx.authorizedToolCall;
  const scope = ctx.execution?.scope;
  return call?.toolId === COMPUTER_USE_DIRECT_ID && call.approvalRequired === true && call.args === args
    && (!ctx.execution || (scope?.agentId === "main" && scope.parentRunId === ctx.runId && scope.childRunId === ctx.runId));
}

export function createDirectControlTool(port: DirectControlToolPort): ToolDefinition {
  const available = () => { try { return port.isAvailable() === true; } catch { return false; } };
  const tool: ToolDefinition = {
    id: COMPUTER_USE_DIRECT_ID, name: "电脑直接操作",
    description: "在已授权的当前前台窗口点按计算器标准键，或操作记事本编辑区。不自动切换应用。",
    enabled: true, modes: ["work", "code"], needsContext: true,
    risk: "input-control", effectKind: "external_side_effect", isConcurrencySafe: () => false,
    verificationPolicy: "none", explicitOutcome: true, isAvailable: available,
    inputSchema: {
      type: "object", required: ["app", "kind"], properties: {
        app: { type: "string", enum: ["calculator", "notepad"] },
        kind: { type: "string", description: "\u4ec5 Work: calculate (app=calculator) uses an explicit user formula, e.g. calculator 1+2. Clears calculator first. Never replay.", enum: ["press", "focus-editor", "type", "calculate"] },
        key: { type: "string", description: "计算器数字或标准运算键" },
        text: { type: "string", description: "欲输入到记事本的纯文本" },
      },
    },
    validateArgs: args => isOperatorPlan(args) || parseDirectControlAction(args)
      ? { valid: true } : { valid: false, message: "操作不在已支持的范围内。" },
    async execute(args, ctx) {
      if (isOperatorPlan(args)) {
        if (!contextAllows(args, ctx)) throw blocked();
        return executeOperatorPlan(args, ctx, port, () => available()
          && ctx.revalidateToolPermission?.(COMPUTER_USE_DIRECT_ID, args, true) === true);
      }
      const action = parseDirectControlAction(args);
      if (!action || !contextAllows(args, ctx)) throw blocked();
      const request = Object.freeze({ action, conversationId: ctx.conversationId, runId: ctx.runId, mode: ctx.mode,
        signal: ctx.signal, runScope: getToolRunScope(ctx), callScope: directControlCallScope(args) });
      const allowed = () => available() && !ctx.signal.aborted
        && ctx.revalidateToolPermission?.(COMPUTER_USE_DIRECT_ID, args, true) === true
        && port.isTrustedRun(request) === true;
      if (!allowed()) throw blocked();
      let outcome: Awaited<ReturnType<DirectControlToolPort["execute"]>>;
      try { outcome = await port.execute(request); } catch { throw unknown(); }
      if (outcome === "not-delivered") throw blocked();
      if (outcome !== "delivered" || !allowed()) throw unknown();
      return JSON.stringify({ state: "delivered" });
    },
  };
  builtIns.set(tool, { port, execute: tool.execute });
  return tool;
}
