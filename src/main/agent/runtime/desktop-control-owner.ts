import type { DesktopGrant, DesktopWriteMode } from "../../../shared/desktop-control";
import { DESKTOP_TASK_TIMEOUT_MS } from "../../platform/computer-use/desktop-control-grant";
import { adviseCuaRoute } from "../../platform/computer-use/cua-route-advisor";
import { getStableBackgroundNodeKey } from "../../platform/computer-use/background-executor";
import { DesktopWindowSelectionChanged, type DesktopAction, type DesktopFrame, type DesktopOutcome, type DesktopTarget, type DesktopWindow, type DesktopDisplay, type ScreenAction, type ScreenTarget } from "../../platform/computer-use/desktop-action";
import { ForegroundCaptureFailure } from "../../platform/computer-use/foreground-executor";
import { logger, LogTag } from "../../base/logging/logger";
import type { InteractiveExecutionLease } from "../../base/lifecycle/interactive-execution-exclusion";
import { OTEL_GENAI_ATTRS, withSpan } from "../../base/telemetry";
import { samePrivateFramePixels } from "./desktop-private-frame";
import { createDesktopStallDetector, type DesktopStallDetector } from "./desktop-stall-detector";
import { createDesktopTrailLedger, type DesktopTrailLedger, type DesktopTrailSummary, type TrailActionKind, type TrailCoords, type TrailOutcomeState } from "./desktop-trail-ledger";

import { DesktopOperatorWindowLimit, type DesktopOperatorFrame } from "./desktop-operator-window";
import type { LocalDesktopObservationReceipt } from "./desktop-operator-local-observation";
import type { IndependentDesktopModel } from "./desktop-operator-model-port";

type PrivateDesktopObservation = {
  observe(frame: DesktopOperatorFrame, allowClick: boolean): Promise<LocalDesktopObservationReceipt>;
  close(): void;
};

export const desktopToolId = "computer_use_desktop";
export type DesktopControlLane = "firefly" | "march7";
export type DesktopBackgroundFailureCode = "E_DESKTOP_BACKGROUND_NOT_APPROVED" | "E_DESKTOP_WINDOW_SELECTION_CANCELLED"
  | "E_DESKTOP_WINDOW_SELECTION_CHANGED" | "E_DESKTOP_WINDOW_LIST_UNAVAILABLE" | "E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE"
  | "E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED" | "E_DESKTOP_BACKGROUND_ACTION_UNKNOWN";
export interface DesktopRunAccess {
  /** Set by the trusted run adapter, never by model/tool arguments. */
  lane?: DesktopControlLane;
  runId: string;
  scope?: string;
  signal: AbortSignal;
  valid(): boolean;
  interrupt?(): void;
  recoverable?(): void;
  /** First background observation only. No native text, window metadata, or content. */
  reportBackgroundFailure?(code: DesktopBackgroundFailureCode): void;
  /** Optional trial lane selected by trusted Main before the run. Never selected by tool arguments. */
  openPrivateObservation?(signal: AbortSignal, valid: () => boolean): PrivateDesktopObservation;
  privateClickObjective?: string;
  independentModel?: Pick<IndependentDesktopModel, "receive" | "action" | "end">;
  /** Optional readonly callback receiving non-sensitive folded trail summaries. Never includes text, keys, or screenshots. */
  recordTrail?(summary: DesktopTrailSummary): void;
  receiveImage(image: NonNullable<DesktopFrame["image"]>, valid: () => boolean): void;
}
interface DesktopExecutor<Target = DesktopTarget, Action = DesktopAction> {
  observe(grant: DesktopGrant, target: Target): Promise<DesktopFrame>;
  act(grant: DesktopGrant, target: Target, frame: DesktopFrame, action: Action): Promise<DesktopOutcome>;
  close(): Promise<void>;
}
interface Dependencies {
  /** Shared Main reservation with the manual user terminal, never a tool parameter. */
  tryAcquireExclusive(): InteractiveExecutionLease | null;
  getGrant(): DesktopGrant;
  getSelectedMode?(): DesktopGrant["mode"];
  authorize?(mode: DesktopWriteMode, access: DesktopRunAccess): Promise<DesktopGrant | null>;
  approvePrivateClick?(click: Readonly<{ x: number; y: number; goal: string }>, access: DesktopRunAccess, signal: AbortSignal): Promise<boolean>;
  grantSignal(): AbortSignal;
  isGrantCurrent(grant: DesktopGrant): boolean;
  releaseBackgroundTask?(grant: DesktopGrant): void;
  pick(mode: DesktopWriteMode, signal: AbortSignal, access: DesktopRunAccess): Promise<DesktopWindow | null>;
  refreshWindow?(window: DesktopWindow, signal: AbortSignal): Promise<DesktopWindow | null>;
  executor(mode: "background"): DesktopExecutor;
  getForegroundDisplay(): DesktopDisplay | null;
  screenExecutor(): DesktopExecutor<ScreenTarget, ScreenAction>;
  beginForeground(): { acting(): void; release(reaped: boolean): void } | null;
}
type Run = {
  access: DesktopRunAccess;
  grant: DesktopGrant;
  abort: AbortController;
  signal: AbortSignal;
  session?:
    | { mode: "foreground"; target: ScreenTarget; executor: DesktopExecutor<ScreenTarget, ScreenAction> }
    | { mode: "background"; target: DesktopTarget; executor: DesktopExecutor };
  ui?: NonNullable<ReturnType<Dependencies["beginForeground"]>>;
  frame?: DesktopFrame;
  privateObservation?: PrivateDesktopObservation;
  proposedClick?: { snapshotId: string; image: NonNullable<DesktopFrame["image"]>; x: number; y: number; expiresAt: number };
  privateClickAttempted?: true;
  privateStage?: PrivateStage;
  stallDetector?: DesktopStallDetector;
  trailLedger?: DesktopTrailLedger;
  routeTier?: string;
  steps: number;
  closing?: Promise<void>;
};

const SAFE_DESKTOP_ACTION_KINDS: ReadonlySet<string> = new Set([
  "observe", "select_window", "click", "double_click", "right_click",
  "type", "key", "scroll", "move", "drag", "wheel", "finish", "apply_private_click",
]);
function safeDesktopActionKind(value: unknown): string {
  return typeof value === "string" && SAFE_DESKTOP_ACTION_KINDS.has(value) ? value : "unknown";
}

function extractTrailCoords(action: DesktopAction | ScreenAction): TrailCoords | undefined {
  if (!("x" in action) || !("y" in action)) return undefined;
  return action.kind === "drag"
    ? { x: action.x, y: action.y, toX: action.toX, toY: action.toY }
    : { x: action.x, y: action.y };
}
function targetRoleForAction(frame: DesktopFrame, action: DesktopAction | ScreenAction): string | undefined {
  if (!("elementRef" in action)) return undefined;
  return frame.nodes.find(n => n.elementRef === action.elementRef)?.role;
}
function contextKeyForSession(session: NonNullable<Run["session"]>): string {
  if (session.mode === "foreground") {
    const { left, top, width, height } = session.target.display;
    return `${left}:${top}:${width}:${height}`;
  }
  return `${session.target.hwnd}:${session.target.pid}:${session.target.processStart}`;
}

type PrivateStage = "open" | "capture" | "observation_wire" | "proposal" | "approval" | "recheck" | "delivery" | "feedback_capture" | "feedback_wire";
const privateReason = (cause: unknown) => {
  if (cause instanceof ForegroundCaptureFailure) return cause.kind;
  if (!(cause instanceof Error)) return "unexpected";
  if (cause.name === "AbortError") return "scope_ended";
  switch (cause.message) {
    case "DESKTOP_OPERATOR_WINDOW_EXCEEDED": return "window_limit";
    case "DESKTOP_OPERATOR_WINDOW_UNAVAILABLE": return "window_config";
    case "DESKTOP_OPERATOR_LOCAL_MODEL_REQUIRED": return "local_model_required";
    case "DESKTOP_OPERATOR_REPLY_INVALID": return "reply_invalid";
    case "DESKTOP_OPERATOR_HTTP_REJECTED": return "http_rejected";
    case "DESKTOP_OPERATOR_TRANSPORT_UNAVAILABLE": return "transport_unavailable";
    case "DESKTOP_IMAGE_UNAVAILABLE": return "image_unavailable";
    case "DESKTOP_OBSERVATION_INVALID": case "DESKTOP_OPERATOR_SCOPE_UNAVAILABLE": return "scope_ended";
    case "MEMORY_TASK_TOKEN_BUDGET_EXCEEDED": case "MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE":
    case "MEMORY_TASK_TOKEN_OUTPUT_UNVERIFIED": return "task_budget";
    default: return "unexpected";
  }
};
function logPrivateFailure(access: DesktopRunAccess, stage: PrivateStage, reason: ReturnType<typeof privateReason> | "not_approved" | "frame_changed" | "effect_unknown", cause?: unknown) {
  // Only numeric dimensions/counts on a known capacity error. Never include
  // identities, content, screenshots, raw exceptions or provider responses.
  if (access.openPrivateObservation) logger.warn(LogTag.Runtime, "private-desktop.failure", { stage, reason,
    ...(reason === "window_limit" && cause instanceof DesktopOperatorWindowLimit ? { capacity: cause.measurements } : {}) });
}

export function parseDesktopAction(args: Record<string, unknown>): DesktopAction | ScreenAction | null {
  const { kind, snapshotId, x, y, toX, toY, delta, elementRef, text, key, direction, amount } = args;
  if (typeof snapshotId !== "string" || snapshotId.length > 128) return null;
  const exact = (...fields: string[]) => Object.keys(args).length === fields.length + 2 && fields.every(k => Object.hasOwn(args,k));
  const coord = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 32768;
  const ref = typeof elementRef === "string" && elementRef.length > 0 && elementRef.length <= 128;
  if (kind === "click" && ref && exact("elementRef")) return { kind, elementRef: elementRef as string };
  if (kind === "type" && ref && typeof text === "string" && text.length <= 1024 && exact("elementRef","text")) return { kind, elementRef: elementRef as string, text };
  if (kind === "key" && ref && typeof key === "string" && key.length <= 32 && exact("elementRef","key")) return { kind, elementRef: elementRef as string, key };
  if (kind === "scroll" && (direction === "up" || direction === "down") && typeof amount === "number" && Number.isInteger(amount) && amount > 0 && amount <= 10 && exact("direction","amount")) return { kind, direction, amount };
  if (kind === "type" && typeof text === "string" && text.length <= 1024 && exact("text")) return { kind, text };
  if (kind === "key" && typeof key === "string" && key.length <= 32 && exact("key")) return { kind, key: key.toLowerCase() };
  if (!coord(x) || !coord(y)) return null;
  if ((kind === "move" || kind === "click" || kind === "double_click" || kind === "right_click") && exact("x","y")) return { kind, x, y };
  if (kind === "drag" && coord(toX) && coord(toY) && exact("x","y","toX","toY")) return { kind, x, y, toX, toY };
  if (kind === "wheel" && typeof delta === "number" && Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= 1200 && exact("x","y","delta")) return { kind, x, y, delta };
  return null;
}

const rejected = { state: "rejected", hint: "桌面控制未执行。不要转用 Shell，也不要自动切换模式。" } as const;
export function createDesktopControlOwner(deps: Dependencies) {
  const selectedMode = (lane: DesktopControlLane = "firefly") => {
    const preferred = deps.getSelectedMode?.() ?? deps.getGrant().mode;
    return lane === "march7" && preferred !== "readonly" ? "background" : preferred;
  };
  let active: Run | undefined;
  let runGeneration = 0;
  let busy = false;
  let exclusive: InteractiveExecutionLease | undefined;
  const releaseExclusiveWhenIdle = () => {
    // A confirmed executor close can race an outstanding observation/authorization.
    // Keep the reservation until both the native owner and the invocation have ended.
    if (busy || active || !exclusive) return;
    const lease = exclusive;
    exclusive = undefined;
    lease.release();
  };
  let selected: { scope: string; grant: DesktopGrant; window: DesktopWindow } | undefined;
  const ended = new WeakSet<DesktopRunAccess>();
  const live = (r: Run) => r === active && !r.signal.aborted && r.access.valid() && deps.isGrantCurrent(r.grant);
  const stop = async (reason?: "interrupted" | "finished") => {
    const r = active;
    if (!r) return;
    if (r.closing) return r.closing;
    ended.add(r.access);
    r.closing = Promise.resolve().then(async () => {
      let reaped = false;
      try { await r.session?.executor.close(); reaped = true; }
      finally {
        r.ui?.release(reaped);
        if (reaped && active === r) {
          active = undefined;
          releaseExclusiveWhenIdle();
        }
        if (!reaped) r.closing = undefined;
      }
    });
    if (reason === "interrupted" && r.session?.mode === "foreground") r.access.interrupt?.();
    r.abort.abort();
    if (r.access.lane === "march7") deps.releaseBackgroundTask?.(r.grant);
    r.privateObservation?.close();
    r.access.independentModel?.end(reason === "finished");
    r.proposedClick = undefined;
    return r.closing;
  };
  const observe = async (r: Run, feedback = false) => {
    const session = r.session!;
    r.privateStage = feedback ? "feedback_capture" : "capture";
    const frame = session.mode === "foreground"
      ? await session.executor.observe(r.grant, session.target)
      : await session.executor.observe(r.grant, session.target);
    if (!live(r) || !frame.snapshotId) throw Error("DESKTOP_OBSERVATION_INVALID");
    if (r.grant.mode === "foreground" && (!frame.image || frame.image.png.length > 12 * 1024 * 1024))
      throw Error("DESKTOP_IMAGE_UNAVAILABLE");
    if (r.privateObservation && frame.image) {
      r.proposedClick = undefined;
      const expiresAt = Date.now() + 30_000;
      const maySuggestClick = !!deps.approvePrivateClick && !!r.access.privateClickObjective && !r.privateClickAttempted;
      r.privateStage = feedback ? "feedback_wire" : "observation_wire";
      const privateObservation = await r.privateObservation.observe({
        snapshotId: frame.snapshotId, png: frame.image.png,
        width: frame.image.width, height: frame.image.height,
        // Earlier frames are context only: neither transferable nor authorized for actions.
        valid: () => live(r),
      }, maySuggestClick);
      if (!live(r)) throw Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
      if (privateObservation.state === "observed")
        return { snapshotId: frame.snapshotId, mode: "foreground" as const, privateObservation };
      r.privateStage = "proposal";
      const { x, y } = privateObservation;
      if (!maySuggestClick || Date.now() >= expiresAt || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)
        || x < 0 || y < 0 || x >= frame.image.width || y >= frame.image.height)
        throw Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
      r.proposedClick = { snapshotId: frame.snapshotId, image: frame.image, x, y, expiresAt };
      return { snapshotId: frame.snapshotId, mode: "foreground" as const, privateObservation: { state: "proposed-click" as const } };
    }
    r.frame = frame;
    if (r.grant.mode === "foreground" && frame.image) {
      if (r.access.independentModel) {
        if (!r.access.independentModel.receive({
          snapshotId: frame.snapshotId, ...frame.image, valid: () => live(r),
        })) throw Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
      } else r.access.receiveImage(frame.image, () => live(r) && r.frame === frame);
    }
    if (session.mode === "foreground" && frame.image)
      return { snapshotId: frame.snapshotId, mode: session.mode, width: frame.image.width, height: frame.image.height };
    return { snapshotId: frame.snapshotId, nodes: frame.nodes.slice(0, 100) };
  };
  const stopRun = (access: DesktopRunAccess) => active?.access === access ? stop() : Promise.resolve();
  const emitTrail = (r: Run, entry: {
    actionKind: TrailActionKind;
    outcomeState: TrailOutcomeState;
    coords?: TrailCoords;
    targetRole?: string;
    verification?: "exact_text_readback";
    stalled?: boolean;
  }) => {
    if (!r.trailLedger) return;
    try {
      r.trailLedger.record({ step: r.steps, ...entry });
      r.trailLedger.emitSummary(r.access.recordTrail);
    } catch {
      // Trail recording is strictly best-effort and must never interrupt or retry input.
    }
  };
  // Emergency retries may outlive finally/stopRun. Never target a later session.
  const captureStopTarget = () => {
    const target = active;
    const generation = runGeneration;
    return {
      isCurrent: () => generation === runGeneration,
      stop: (reason?: "interrupted") => target && target === active
        ? stop(reason)
        : target?.closing ?? Promise.resolve(),
    };
  };
  return { stop, stopRun, captureStopTarget, selectedMode, async execute(access: DesktopRunAccess, args: Record<string, unknown>) {
    if (busy || ended.has(access) || access.signal.aborted || !access.valid() || (active && active.access !== access)) return rejected;
    if (!exclusive) {
      exclusive = deps.tryAcquireExclusive() ?? undefined;
      if (!exclusive) return rejected;
    }
    busy = true;
    try {
    let foregroundWritePending = false;
    let diagnosticRun = active;
    let backgroundFirstStep: "approval" | "window_list" | "observation" | undefined;
    const safeAction = safeDesktopActionKind(args.kind);
    const initialMode = active?.grant.mode ?? selectedMode(access.lane);
    return await withSpan({
      kind: "subagent",
      primitive: "desktop_operator",
      name: `desktop_operator.${safeAction}`,
      sessionId: access.scope ?? null,
      runId: access.runId,
      agentName: access.lane === "march7" ? "march7" : "desktop_operator",
      ...(active?.routeTier ? { routeTier: active.routeTier } : {}),
      signal: access.signal,
      attributes: {
        [OTEL_GENAI_ATTRS.toolRealTarget]: `desktop_control:${initialMode}:${safeAction}`,
      },
    }, async (span) => {
    const outcome = await (async () => {
    try {
      if (!active) {
        const mode = selectedMode(access.lane);
        const taskBackground = access.lane === "march7";
        if (mode === "readonly" || (args.kind !== "observe" && !(mode === "background" && args.kind === "select_window")) || Object.keys(args).length !== 1)
          return { state: "rejected", reason: "set_mode_or_observe_first" };
        if (access.openPrivateObservation && mode !== "foreground")
          return { state: "rejected", reason: "private_observation_unavailable" };
        const current = taskBackground ? undefined : deps.getGrant();
        if (taskBackground) backgroundFirstStep = "approval";
        const grant = current?.mode === mode ? current : await deps.authorize?.(mode, access);
        if (!grant || grant.mode !== mode || selectedMode(access.lane) !== mode || !access.valid() || !deps.isGrantCurrent(grant)) {
          ended.add(access);
          if (taskBackground) {
            if (grant) deps.releaseBackgroundTask?.(grant);
            if (!access.signal.aborted && access.valid()) access.reportBackgroundFailure?.("E_DESKTOP_BACKGROUND_NOT_APPROVED");
          }
          return { state: "cancelled", reason: "desktop_grant_not_approved" };
        }
        const routeDecision = adviseCuaRoute({
          target: grant.mode === "background" ? "desktop_window" : "desktop_screen",
          intent: "read",
          capabilities: {
            backgroundUia: grant.mode === "background",
            foregroundVision: grant.mode === "foreground",
          },
          authorizations: {
            backgroundUia: grant.mode === "background",
            foregroundVision: grant.mode === "foreground",
          },
          preferBackground: grant.mode === "background",
          explicitForegroundApproved: grant.mode === "foreground",
        });
        logger.info(LogTag.Runtime, "desktop-control.route", {
          tier: routeDecision.selectedTier,
          reasonCode: routeDecision.reasonCode,
          ...(routeDecision.selectedTier === "L4_FOREGROUND_VISION" ? {
            necessity: "full_display_observation",
            rejectedTiers: routeDecision.rejectedTiers.map(({ tier, code }) => ({ tier, code })),
          } : {}),
        });
        if (routeDecision.selectedTier !== "L3_BACKGROUND_UIA" && routeDecision.selectedTier !== "L4_FOREGROUND_VISION") {
          ended.add(access);
          if (taskBackground) deps.releaseBackgroundTask?.(grant);
          return { state: "rejected", reason: routeDecision.reasonCode, hint: routeDecision.reason };
        }
        const abort = new AbortController();
        const timeout = AbortSignal.timeout(DESKTOP_TASK_TIMEOUT_MS);
        const signal = AbortSignal.any([abort.signal, access.signal, deps.grantSignal(), timeout]);
        const normalizedRouteTier = routeDecision.selectedTier.slice(0, 2);
        const r: Run = {
          access, grant, abort, signal, steps: 0,
          routeTier: normalizedRouteTier,
          stallDetector: createDesktopStallDetector(),
          trailLedger: createDesktopTrailLedger({ runId: access.runId, mode: grant.mode, routeTier: routeDecision.selectedTier }),
        };
        span.setAttribute(OTEL_GENAI_ATTRS.routeTier, normalizedRouteTier);
        span.setAttribute(OTEL_GENAI_ATTRS.toolRealTarget, `desktop_control:${grant.mode}:${safeAction}`);
        runGeneration++;
        active = r;
        diagnosticRun = r;
        if (grant.mode === "foreground") {
          const display = deps.getForegroundDisplay();
          if (!display || !live(r)) { await stop(); return { state: "cancelled", reason: "display_unavailable" }; }
          r.ui = deps.beginForeground() ?? undefined;
          if (!r.ui) { await stop(); return rejected; }
          const target = { display: Object.freeze({ ...display }), signal, validate: () => live(r) };
          r.privateObservation = access.openPrivateObservation?.(signal, target.validate);
          if (!live(r)) { await stop(); return rejected; }
          r.session = { mode: "foreground", target, executor: deps.screenExecutor() };
        } else {
          const cached = !taskBackground && args.kind === "observe" && access.scope && selected?.scope === access.scope && selected.grant === grant
            ? selected.window : undefined;
          if (!taskBackground && args.kind === "select_window") selected = undefined;
          backgroundFirstStep = "window_list";
          const window = cached
            ? deps.refreshWindow ? await deps.refreshWindow(cached, signal) : cached
            : await deps.pick("background", signal, access);
          if (!window || !live(r)) {
            if (!window && cached) selected = undefined;
            if (!window && live(r)) access.reportBackgroundFailure?.("E_DESKTOP_WINDOW_SELECTION_CANCELLED");
            await stop();
            return { state: "cancelled", reason: cached ? "previous_window_unavailable" : "window_selection_cancelled" };
          }
          if (!taskBackground && access.scope) selected = { scope: access.scope, grant, window };
          const target = { ...window, signal, validate: () => live(r) };
          r.session = { mode: "background", target, executor: deps.executor("background") };
        }
        if (!live(r)) { await stop(); return rejected; }
        signal.addEventListener("abort", () => {
          if (timeout.aborted && r.session?.mode === "foreground") access.recoverable?.();
          void stop().catch(() => {});
        }, { once: true });
        if (grant.mode === "background") backgroundFirstStep = "observation";
        const initial = await observe(r);
        emitTrail(r, { actionKind: "observe", outcomeState: "observed" });
        return { state: "observed", mode: grant.mode, ...initial };
      }
      const r = active;
      if (!live(r)) { await stop(); return rejected; }
      if (args.kind === "finish" && Object.keys(args).length === 1) {
        emitTrail(r, { actionKind: "finish", outcomeState: "closed" });
        await stop("finished");
        return { state: "closed" };
      }
      const applyPrivate = r.privateObservation && args.kind === "apply_private_click" && Object.keys(args).length === 2;
      if (r.privateObservation && !applyPrivate && (args.kind !== "observe" || Object.keys(args).length !== 1))
        return { state: "rejected", reason: "private_observation_only" };
      if (++r.steps > 20) {
        if (r.session?.mode === "foreground") access.recoverable?.();
        await stop();
        return { state: "rejected", reason: "desktop_step_limit" };
      }
      if (args.kind === "observe" && Object.keys(args).length === 1) {
        const observed = await observe(r);
        emitTrail(r, { actionKind: "observe", outcomeState: "observed" });
        return { state: "observed", ...observed };
      }
      if (applyPrivate) {
        const proposed = r.proposedClick, session = r.session, approve = deps.approvePrivateClick, goal = r.access.privateClickObjective;
        if (!proposed || !goal || !approve || r.privateClickAttempted || session?.mode !== "foreground"
          || proposed.snapshotId !== args.snapshotId || Date.now() >= proposed.expiresAt)
          return { state: "rejected", reason: "fresh_snapshot_required" };
        r.proposedClick = undefined;
        r.privateClickAttempted = true;
        r.privateStage = "approval";
        if (!await approve({ x: proposed.x, y: proposed.y, goal }, access, r.signal) || !live(r) || Date.now() >= proposed.expiresAt) {
          logPrivateFailure(access, "approval", live(r) && Date.now() < proposed.expiresAt ? "not_approved" : "scope_ended");
          return { state: "rejected", reason: "private_click_not_approved" };
        }
        // The approval window can steal focus. Capture again on the same target;
        // no input if even one screen pixel changed before the click.
        r.privateStage = "recheck";
        const fresh = await session.executor.observe(r.grant, session.target);
        if (!live(r) || Date.now() >= proposed.expiresAt || !fresh.snapshotId || !fresh.image
          || !samePrivateFramePixels(proposed.image, fresh.image)
          || !live(r) || Date.now() >= proposed.expiresAt) {
          logPrivateFailure(access, "recheck", live(r) && Date.now() < proposed.expiresAt ? "frame_changed" : "scope_ended");
          return { state: "rejected", reason: "fresh_snapshot_required" };
        }
        r.frame = fresh;
        args = { kind: "click", x: proposed.x, y: proposed.y, snapshotId: fresh.snapshotId };
      }
      const action = parseDesktopAction(args);
      const frame = r.frame;
      if (!action || !frame || frame.snapshotId !== args.snapshotId)
        return { state: "rejected", reason: "fresh_snapshot_required", hint: "在当前任务重新 observe，不追加授权、不换模式。" };
      const session = r.session!;
      let result: DesktopOutcome;
      if (session.mode === "foreground") {
        if ("elementRef" in action || action.kind === "scroll")
          return { state: "rejected", reason: "screen_action_required", hint: "前台使用截图坐标或 key/text，不使用 elementRef。" };
        const authorizedAction = r.access.independentModel
          ? r.access.independentModel.action(frame.snapshotId, action) : action;
        if (!authorizedAction || !live(r)) return { state: "rejected", reason: "fresh_snapshot_required" };
        r.frame = undefined;
        r.ui?.acting();
        foregroundWritePending = true;
        r.privateStage = "delivery";
        result = await session.executor.act(r.grant, session.target, frame, authorizedAction);
        foregroundWritePending = result.state === "unknown" || result.state === "delivered";
      } else {
        if (!("elementRef" in action) && action.kind !== "scroll")
          return { state: "rejected", reason: "background_action_required" };
        r.frame = undefined;
        result = await session.executor.act(r.grant, session.target, frame, action);
      }
      const contextKey = contextKeyForSession(session);
      const trailCoords = extractTrailCoords(action);
      const targetRole = targetRoleForAction(frame, action);
      const stableTargetId = (() => {
        if (!("elementRef" in action)) return undefined;
        const backed = getStableBackgroundNodeKey(frame, action.elementRef);
        if (backed) return backed;
        const index = frame.nodes.findIndex(n => n.elementRef === action.elementRef);
        if (index < 0) return undefined;
        const node = frame.nodes[index]!;
        let ordinal = 0;
        for (let i = 0; i < index; i++) {
          const prev = frame.nodes[i]!;
          if (prev.role === node.role && prev.name === node.name) ordinal++;
        }
        const actions = node.actions ? [...node.actions].sort().join(",") : "";
        const bx = typeof node.x === "number" ? Math.round(node.x / 8) : "";
        const by = typeof node.y === "number" ? Math.round(node.y / 8) : "";
        return `${node.role}|${node.name}|#${ordinal}|${actions}|${bx},${by}`;
      })();
      if (!live(r) || result.state === "unknown") {
        r.stallDetector?.record({ mode: session.mode, contextKey, action, stableTargetId, before: frame, outcome: result });
        emitTrail(r, { actionKind: applyPrivate ? "apply_private_click" : action.kind, coords: trailCoords, targetRole, outcomeState: "unknown" });
        logPrivateFailure(access, "delivery", "effect_unknown");
        if (session.mode === "background" && r.access.lane === "march7" && !access.signal.aborted)
          access.reportBackgroundFailure?.("E_DESKTOP_BACKGROUND_ACTION_UNKNOWN");
        if (session.mode === "foreground" && live(r)) access.recoverable?.();
        await stop();
        return { state: "unknown", effectState: "unknown", hint: "操作效果未知，不得重试；请核对目标窗口。" };
      }
      if (result.state === "background_unavailable") {
        emitTrail(r, { actionKind: action.kind, coords: trailCoords, targetRole, outcomeState: "background_unavailable" });
        return { ...result, hint: r.access.lane === "march7"
          ? "三月七不能在当前窗口后台执行此动作，不切换到前台。"
          : "此动作不能纯后台执行。需要时由用户手动切换设置。" };
      }
      if (result.state === "delivered" || result.state === "confirmed" || result.state === "foreground_unavailable") {
        try {
          const observed = await observe(r, true);
          const afterFrame = r.privateObservation ? undefined : r.frame;
          const stall = r.stallDetector?.record({
            mode: session.mode,
            contextKey,
            action,
            stableTargetId,
            before: frame,
            after: afterFrame,
            outcome: result,
          });
          emitTrail(r, {
            actionKind: applyPrivate ? "apply_private_click" : action.kind,
            coords: trailCoords,
            targetRole,
            outcomeState: result.state,
            verification: result.verification,
            stalled: stall?.stalled || undefined,
          });
          return {
            ...result,
            ...observed,
            ...(stall?.stalled ? { stalled: true as const, stallReason: stall.reason, consecutiveNoChange: stall.consecutiveNoChange } : {}),
            ...(result.state === "foreground_unavailable"
              ? { hint: "动作未执行（用户临时移动鼠标或界面变化）；已刷新画面，请基于最新截图继续当前任务，不要重复询问授权。" } : {}),
          };
        } catch (cause) {
          emitTrail(r, {
            actionKind: applyPrivate ? "apply_private_click" : action.kind,
            coords: trailCoords,
            targetRole,
            outcomeState: foregroundWritePending ? "unknown" : result.state,
            verification: result.verification,
          });
          logPrivateFailure(access, r.privateStage ?? "feedback_capture", privateReason(cause), cause);
          if (session.mode === "background" && r.access.lane === "march7" && !access.signal.aborted) {
            if (result.state === "confirmed") access.reportBackgroundFailure?.("E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED");
            else if (result.state === "delivered") access.reportBackgroundFailure?.("E_DESKTOP_BACKGROUND_ACTION_UNKNOWN");
          }
          if (session.mode === "foreground" && live(r)) access.recoverable?.();
          await stop();
          if (foregroundWritePending) return { state: "unknown", effectState: "unknown", hint: "已投递，无法确认效果。不得自动重试。" };
          return { ...result, hint: "未取得新观察；不要重试原动作。" };
        }
      }
      return result;
    } catch (cause) {
      if (backgroundFirstStep && !access.signal.aborted && access.valid()) {
        access.reportBackgroundFailure?.(backgroundFirstStep === "approval" ? "E_DESKTOP_BACKGROUND_NOT_APPROVED"
          : backgroundFirstStep === "window_list" ? cause instanceof DesktopWindowSelectionChanged
            ? "E_DESKTOP_WINDOW_SELECTION_CHANGED" : "E_DESKTOP_WINDOW_LIST_UNAVAILABLE"
            : "E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE");
      }
      logPrivateFailure(access, diagnosticRun?.privateStage ?? "open", diagnosticRun?.signal.aborted ? "scope_ended" : privateReason(cause), cause);
      if (!access.openPrivateObservation && active?.session?.mode === "foreground" && live(active)) access.recoverable?.();
      await stop().catch(() => {});
      if (foregroundWritePending) return { state: "unknown", effectState: "unknown", hint: "桌面操作未能确认，请勿重试。" };
      if (cause instanceof DesktopWindowSelectionChanged) return { state: "cancelled", reason: "window_selection_changed" };
      if (access.openPrivateObservation) return { state: "rejected", reason: "private_observation_unavailable" };
      return { state: "rejected", reason: cause instanceof Error && cause.message === "DESKTOP_IMAGE_UNAVAILABLE"
        ? "image_unavailable" : "window_or_observation_unavailable",
        hint: selectedMode(access.lane) === "foreground" ? "未取得可用的整屏截图，停止操作，不要改用窗口或 Shell。" : "不要要求重新授权。仅在目标关闭或明确要换窗时重新选择窗口。" };
    }
    })();
    if (outcome && typeof outcome === "object" && "state" in outcome) {
      const state = (outcome as { state?: unknown }).state;
      if (state === "cancelled") span.end({ status: "cancelled", errorType: "cancelled" });
      else if (state === "unknown") span.end({ status: "error", errorType: "effect_unknown" });
    }
    return outcome;
    });
    } finally {
      busy = false;
      releaseExclusiveWhenIdle();
    }
  } };
}
export type DesktopControlOwner = ReturnType<typeof createDesktopControlOwner>;
