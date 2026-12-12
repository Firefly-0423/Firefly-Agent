import type { DirectControlAction } from "../../platform/computer-use/direct-control-action";
import { parseDirectControlAction } from "../../platform/computer-use/direct-control-action";
import { getToolRunScope, type ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { DirectControlToolPort, DirectControlToolRequest } from "./computer-use-direct-tool";

type Authority = DirectControlToolPort & {
  stopUncertainRun(request: DirectControlToolRequest): void;
  authorize(request: DirectControlToolRequest, current: () => boolean): Promise<boolean>;
};

// Deterministic, data-only planner. No tool, DOM, screenshot, approval or window references.
// A tool argument, page text or worker message cannot supply the operands.
export function proposeDesktopSteps(query: string): readonly DirectControlAction[] | null {
  if (typeof query !== "string" || query.length > 80) return null;
  const match = /^(?:请)?(?:用|使用)?(?:计算器|calculator)\s*(?:计算|算一下|算)?\s*(\d{1,3})\s*([+*/-])\s*(\d{1,3})[=？?。]?$/i.exec(query.normalize("NFKC").trim());
  if (!match || (match[2] === "/" && Number(match[3]) === 0)) return null;
  const operator = { "+": "add", "-": "subtract", "*": "multiply", "/": "divide" }[match[2]!];
  const keys = ["clear", ...match[1]!, operator, ...match[3]!, "equals"];
  const steps: DirectControlAction[] = [];
  for (const key of keys) {
    const step = parseDirectControlAction({ app: "calculator", kind: "press", key });
    if (!step || steps.length >= 9) return null;
    steps.push(Object.freeze(step));
  }
  return Object.freeze(steps);
}

export function isOperatorPlan(args: Record<string, unknown>) {
  return Reflect.ownKeys(args).length === 2 && Object.hasOwn(args, "app") && Object.hasOwn(args, "kind")
    && args.app === "calculator" && args.kind === "calculate";
}

export type OperatorSymbol = "add" | "subtract" | "multiply" | "divide";
export function acceptsDesktopProposal(operator: OperatorSymbol, raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length > 128) return false;
  try {
    const data: unknown = JSON.parse(raw);
    return Array.isArray(data) && data.length === 5 && data[0] === "clear" && data[1] === "left"
      && data[2] === operator && data[3] === "right" && data[4] === "equals";
  } catch { return false; }
}

const attempted = new WeakSet<object>();
const pending = new WeakMap<object, {
  first: DirectControlToolRequest; authority: Authority; steps: readonly DirectControlAction[];
  current(): boolean; elapsed(): number;
}>();

export async function authorizeOperatorPlan(args: Record<string, unknown>, ctx: ToolContext,
  authority: Authority, current: () => boolean, propose: (operator: OperatorSymbol) => Promise<string | null>, clock = () => performance.now()): Promise<boolean> {
  if (!isOperatorPlan(args) || ctx.mode !== "work" || ctx.caller !== "firefly" || ctx.strictWorkspacePolicy
    || !ctx.signal || ctx.signal.aborted || !ctx.conversationId || !ctx.runId || !current()
    || (ctx.execution && ctx.execution.scope.agentId !== "main")) return false;
  const runScope = getToolRunScope(ctx);
  const steps = proposeDesktopSteps(ctx.userQuery);
  if (!steps || attempted.has(runScope) || pending.has(args)) return false;
  attempted.add(runScope);
  const key = steps.find(step => step.kind === "press" && ["add","subtract","multiply","divide"].includes(step.key));
  if (!key || key.kind !== "press") return false;
  const operator = key.key as OperatorSymbol;
  const proposal = await propose(operator);
  if (!current() || ctx.signal.aborted || !acceptsDesktopProposal(operator, proposal)) return false;
  const first = Object.freeze({ action: steps[0]!, conversationId: ctx.conversationId, runId: ctx.runId,
    mode: "work" as const, signal: ctx.signal, runScope, callScope: Object.freeze({}) });
  let start: number | undefined;
  const elapsed = () => start === undefined ? 0 : Math.round(clock() - start);
  const valid = () => current() && elapsed() < 30000;
  if (!await authority.authorize(first, valid) || !current()) return false;
  start = clock();
  pending.set(args, { first, authority, steps, current: valid, elapsed });
  return true;
}

// Main consumes one approved plan. Each later step needs a fresh single-use claim on
// the same live session, not an opportunity to acquire a different window.
export async function executeOperatorPlan(args: object, ctx: ToolContext, port: DirectControlToolPort,
  revalidate: () => boolean): Promise<string> {
  const plan = pending.get(args);
  pending.delete(args);
  const refused = () => new ToolExecutionError("E_OPERATOR_DENIED", "桌面计划未执行。", "permission_denied");
  if (!plan || plan.authority !== port || plan.first.runScope !== getToolRunScope(ctx)
    || ctx.mode !== "work" || ctx.signal !== plan.first.signal || ctx.runId !== plan.first.runId
    || ctx.conversationId !== plan.first.conversationId) throw refused();
  const live = () => !plan.first.signal.aborted && plan.current() && revalidate();
  const steps: { step: number; route: string; state: string; elapsedMs: number }[] = [];
  let request = plan.first;
  let started = false;
  try {
    for (const action of plan.steps) {
      if (!live()) throw refused();
      if (steps.length) {
        request = Object.freeze({ ...plan.first, action, callScope: Object.freeze({}), previousStep: request.callScope });
        if (!await plan.authority.authorize(request, live)) throw refused();
      }
      if (!live() || !port.isTrustedRun(request)) throw refused();
      started = true;
      const outcome = await port.execute(request);
      if (outcome === "not-delivered" && !steps.length) { started = false; throw refused(); }
      if (outcome !== "delivered" || !live()) throw refused();
      steps.push({ step: steps.length + 1, route: "native-uia", state: "delivered", elapsedMs: plan.elapsed() });
    }
  } catch {
    if (!started) throw refused();
    // Reject fresh call scopes as well as replays of the consumed plan. Cleanup
    // failures must never turn a potentially delivered effect into not_applied.
    try { plan.authority.stopUncertainRun(plan.first); } catch { /* fail as unknown below */ }
    throw new ToolExecutionError("E_OPERATOR_UNKNOWN", "桌面计划已中止，可能部分生效，不要自动重试。", "runtime_safety", false, "unknown");
  }
  return JSON.stringify({ state: "delivered", collapsed: true, total: steps.length, steps });
}
