import type { DesktopGrant, DesktopWriteMode } from "../../../shared/desktop-control";
import type { DesktopAction, DesktopFrame, DesktopOutcome, DesktopTarget, DesktopWindow, DesktopDisplay, ScreenAction, ScreenTarget } from "../../platform/computer-use/desktop-action";

export const desktopToolId = "computer_use_desktop";
export interface DesktopRunAccess {
  runId: string;
  scope?: string;
  signal: AbortSignal;
  valid(): boolean;
  interrupt?(): void;
  recoverable?(): void;
  receiveImage(image: NonNullable<DesktopFrame["image"]>, valid: () => boolean): void;
}
interface DesktopExecutor<Target = DesktopTarget, Action = DesktopAction> {
  observe(grant: DesktopGrant, target: Target): Promise<DesktopFrame>;
  act(grant: DesktopGrant, target: Target, frame: DesktopFrame, action: Action): Promise<DesktopOutcome>;
  close(): Promise<void>;
}
interface Dependencies {
  getGrant(): DesktopGrant;
  getSelectedMode?(): DesktopGrant["mode"];
  authorize?(mode: DesktopWriteMode, access: DesktopRunAccess): Promise<DesktopGrant | null>;
  grantSignal(): AbortSignal;
  isGrantCurrent(grant: DesktopGrant): boolean;
  pick(mode: DesktopWriteMode, signal: AbortSignal): Promise<DesktopWindow | null>;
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
  steps: number;
  closing?: Promise<void>;
};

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
  if ((kind === "move" || kind === "click") && exact("x","y")) return { kind, x, y };
  if (kind === "drag" && coord(toX) && coord(toY) && exact("x","y","toX","toY")) return { kind, x, y, toX, toY };
  if (kind === "wheel" && typeof delta === "number" && Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= 1200 && exact("x","y","delta")) return { kind, x, y, delta };
  return null;
}

const rejected = { state: "rejected", hint: "桌面控制未执行。不要转用 Shell，也不要自动切换模式。" } as const;
export function createDesktopControlOwner(deps: Dependencies) {
  const selectedMode = () => deps.getSelectedMode?.() ?? deps.getGrant().mode;
  let active: Run | undefined;
  let runGeneration = 0;
  let busy = false;
  let selected: { scope: string; grant: DesktopGrant; window: DesktopWindow } | undefined;
  const ended = new WeakSet<DesktopRunAccess>();
  const live = (r: Run) => r === active && !r.signal.aborted && r.access.valid() && deps.isGrantCurrent(r.grant);
  const stop = async (reason?: "interrupted") => {
    const r = active;
    if (!r) return;
    if (r.closing) return r.closing;
    ended.add(r.access);
    r.closing = Promise.resolve().then(async () => {
      let reaped = false;
      try { await r.session?.executor.close(); reaped = true; }
      finally {
        r.ui?.release(reaped);
        if (reaped && active === r) active = undefined;
        if (!reaped) r.closing = undefined;
      }
    });
    if (reason === "interrupted" && r.session?.mode === "foreground") r.access.interrupt?.();
    r.abort.abort();
    return r.closing;
  };
  const observe = async (r: Run) => {
    const session = r.session!;
    const frame = session.mode === "foreground"
      ? await session.executor.observe(r.grant, session.target)
      : await session.executor.observe(r.grant, session.target);
    if (!live(r) || !frame.snapshotId) throw Error("DESKTOP_OBSERVATION_INVALID");
    if (r.grant.mode === "foreground" && (!frame.image || frame.image.png.length > 12 * 1024 * 1024))
      throw Error("DESKTOP_IMAGE_UNAVAILABLE");
    r.frame = frame;
    if (r.grant.mode === "foreground" && frame.image)
      r.access.receiveImage(frame.image, () => live(r) && r.frame === frame);
    if (session.mode === "foreground" && frame.image)
      return { snapshotId: frame.snapshotId, mode: session.mode, width: frame.image.width, height: frame.image.height };
    return { snapshotId: frame.snapshotId, nodes: frame.nodes.slice(0, 100) };
  };
  const stopRun = (access: DesktopRunAccess) => active?.access === access ? stop() : Promise.resolve();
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
    busy = true;
    let foregroundWritePending = false;
    try {
      if (!active) {
        const mode = selectedMode();
        if (mode === "readonly" || (args.kind !== "observe" && !(mode === "background" && args.kind === "select_window")) || Object.keys(args).length !== 1)
          return { state: "rejected", reason: "set_mode_or_observe_first" };
        const current = deps.getGrant();
        const grant = current.mode === mode ? current : await deps.authorize?.(mode, access);
        if (!grant || grant.mode !== mode || !access.valid() || !deps.isGrantCurrent(grant)) {
          ended.add(access);
          return { state: "cancelled", reason: "desktop_grant_not_approved" };
        }
        const abort = new AbortController();
        const timeout = AbortSignal.timeout(180_000);
        const signal = AbortSignal.any([abort.signal, access.signal, deps.grantSignal(), timeout]);
        const r: Run = { access, grant, abort, signal, steps: 0 };
        runGeneration++;
        active = r;
        if (grant.mode === "foreground") {
          const display = deps.getForegroundDisplay();
          if (!display || !live(r)) { await stop(); return { state: "cancelled", reason: "display_unavailable" }; }
          r.ui = deps.beginForeground() ?? undefined;
          if (!r.ui) { await stop(); return rejected; }
          const target = { display: Object.freeze({ ...display }), signal, validate: () => live(r) };
          r.session = { mode: "foreground", target, executor: deps.screenExecutor() };
        } else {
          const cached = args.kind === "observe" && access.scope && selected?.scope === access.scope && selected.grant === grant
            ? selected.window : undefined;
          if (args.kind === "select_window") selected = undefined;
          const window = cached
            ? deps.refreshWindow ? await deps.refreshWindow(cached, signal) : cached
            : await deps.pick("background", signal);
          if (!window || !live(r)) {
            if (!window && cached) selected = undefined;
            await stop();
            return { state: "cancelled", reason: cached ? "previous_window_unavailable" : "window_selection_cancelled" };
          }
          if (access.scope) selected = { scope: access.scope, grant, window };
          const target = { ...window, signal, validate: () => live(r) };
          r.session = { mode: "background", target, executor: deps.executor("background") };
        }
        if (!live(r)) { await stop(); return rejected; }
        signal.addEventListener("abort", () => {
          if (timeout.aborted && r.session?.mode === "foreground") access.recoverable?.();
          void stop().catch(() => {});
        }, { once: true });
        return { state: "observed", mode: grant.mode, ...await observe(r) };
      }
      const r = active;
      if (!live(r)) { await stop(); return rejected; }
      if (args.kind === "finish" && Object.keys(args).length === 1) { await stop(); return { state: "closed" }; }
      if (++r.steps > 20) {
        if (r.session?.mode === "foreground") access.recoverable?.();
        await stop();
        return { state: "rejected", reason: "desktop_step_limit" };
      }
      if (args.kind === "observe" && Object.keys(args).length === 1) return { state: "observed", ...await observe(r) };
      const action = parseDesktopAction(args);
      const frame = r.frame;
      if (!action || !frame || frame.snapshotId !== args.snapshotId)
        return { state: "rejected", reason: "fresh_snapshot_required", hint: "在当前任务重新 observe，不追加授权、不换模式。" };
      const session = r.session!;
      let result: DesktopOutcome;
      if (session.mode === "foreground") {
        if ("elementRef" in action || action.kind === "scroll")
          return { state: "rejected", reason: "screen_action_required", hint: "前台使用截图坐标或 key/text，不使用 elementRef。" };
        r.frame = undefined;
        r.ui?.acting();
        foregroundWritePending = true;
        result = await session.executor.act(r.grant, session.target, frame, action);
        foregroundWritePending = result.state === "unknown" || result.state === "delivered";
      } else {
        if (!("elementRef" in action) && action.kind !== "scroll")
          return { state: "rejected", reason: "background_action_required" };
        r.frame = undefined;
        result = await session.executor.act(r.grant, session.target, frame, action);
      }
      if (!live(r) || result.state === "unknown") {
        if (session.mode === "foreground" && live(r)) access.recoverable?.();
        await stop();
        return { state: "unknown", effectState: "unknown", hint: "操作效果未知，不得重试；请核对目标窗口。" };
      }
      if (result.state === "background_unavailable") return { ...result, hint: "此动作不能纯后台执行。需要时由用户手动切换设置。" };
      if (result.state === "delivered" || result.state === "confirmed" || result.state === "foreground_unavailable") {
        try { return { ...result, ...await observe(r), ...(result.state === "foreground_unavailable"
          ? { hint: "动作未执行；已刷新画面，请从新观察重新定位，不要重复询问授权。" } : {}) }; }
        catch {
          if (session.mode === "foreground" && live(r)) access.recoverable?.();
          await stop();
          if (foregroundWritePending) return { state: "unknown", effectState: "unknown", hint: "已投递，无法确认效果。不得自动重试。" };
          return { ...result, hint: "未取得新观察；不要重试原动作。" };
        }
      }
      return result;
    } catch (cause) {
      if (active?.session?.mode === "foreground" && live(active)) access.recoverable?.();
      await stop().catch(() => {});
      if (foregroundWritePending) return { state: "unknown", effectState: "unknown", hint: "桌面操作未能确认，请勿重试。" };
      return { state: "rejected", reason: cause instanceof Error && cause.message === "DESKTOP_IMAGE_UNAVAILABLE"
        ? "image_unavailable" : "window_or_observation_unavailable",
        hint: selectedMode() === "foreground" ? "未取得可用的整屏截图，停止操作，不要改用窗口或 Shell。" : "不要要求重新授权。仅在目标关闭或明确要换窗时重新选择窗口。" };
    } finally { busy = false; }
  } };
}
export type DesktopControlOwner = ReturnType<typeof createDesktopControlOwner>;
