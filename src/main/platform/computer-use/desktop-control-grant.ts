import type { DesktopGrant, DesktopWriteMode, DesktopMode, DesktopControlRecord, DesktopControlStatus } from "../../../shared/desktop-control";

const ttl = 24 * 60 * 60 * 1000;
export const DESKTOP_TASK_TIMEOUT_MS = 180_000;
const readonly = (): DesktopGrant => Object.freeze({ mode: "readonly", grantedAt: 0, expiresAt: 0 });

export function normalizeDesktopGrant(input: unknown, now = Date.now()): DesktopGrant {
  if (!input || typeof input !== "object" || Array.isArray(input)) return readonly();
  const { mode, grantedAt, expiresAt, surface } = input as DesktopGrant;
  if ((mode !== "foreground" && mode !== "background") || !Number.isSafeInteger(grantedAt)
    || !Number.isSafeInteger(expiresAt) || grantedAt < 1 || grantedAt > now
    || expiresAt - grantedAt !== ttl || expiresAt <= now
    || (mode === "foreground" && surface !== "display")) return readonly();
  return Object.freeze({ mode, grantedAt, expiresAt, ...(mode === "foreground" ? { surface: "display" as const } : {}) });
}

function isMode(value: unknown): value is DesktopMode {
  return value === "readonly" || value === "background" || value === "foreground";
}

export function normalizeDesktopControlRecord(input: unknown): DesktopControlRecord {
  if (input === undefined) return { ...readonly(), selectedMode: "foreground" };
  const grant = normalizeDesktopGrant(input);
  // A legacy record has no preference. Migrate only a valid, unexpired authority.
  const preferred = input && typeof input === "object" && Object.hasOwn(input, "selectedMode")
    ? (input as DesktopControlRecord).selectedMode
    : input && typeof input === "object" && (input as DesktopGrant).mode === "foreground" ? "foreground" : grant.mode;
  const selectedMode = isMode(preferred) ? preferred : "readonly";
  return { ...(grant.mode === selectedMode ? grant : readonly()), selectedMode };
}

/** Private Main authority. The IPC projection is a copy, never a bearer token. */
export class DesktopControlGrant {
  private active: DesktopGrant;
  private selected: DesktopMode;
  private cancel = new AbortController();
  private readonly backgroundTasks = new WeakMap<DesktopGrant, { epoch: AbortSignal; run: AbortSignal }>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private retry?: ReturnType<typeof setTimeout>;
  constructor(read: () => unknown, private readonly persist: (value: DesktopControlRecord) => void) {
    const record = normalizeDesktopControlRecord(read());
    this.selected = record.selectedMode;
    this.active = normalizeDesktopGrant(record);
    this.schedule();
  }
  get selectedMode(): DesktopMode { return this.selected; }
  status(): DesktopControlStatus {
    const { mode, grantedAt, expiresAt } = this.getGrant();
    const grantStatus = this.selected === "readonly" ? "readonly" : mode === this.selected ? "active" : "pending";
    return { mode: this.selected, grantStatus, grantedAt, expiresAt };
  }
  selectMode(mode: unknown): DesktopControlStatus {
    if (this.disposed || !isMode(mode)) throw Error("INVALID_DESKTOP_MODE");
    if (mode !== this.selected) {
      this.selected = mode;
      this.revoke();
    }
    return this.status();
  }
  get signal(): AbortSignal { return this.cancel.signal; }
  getGrant(): DesktopGrant {
    if (this.active.mode !== "readonly" && normalizeDesktopGrant(this.active).mode === "readonly") {
      try { this.revoke(); } catch { /* RAM already revoked. Expired values never restore. */ }
    }
    return this.active;
  }
  accepts(grant: DesktopGrant, mode: DesktopWriteMode) {
    const task = this.backgroundTasks.get(grant);
    if (task) {
      const now = Date.now();
      return mode === "background" && !this.disposed && this.selected !== "readonly"
        && task.epoch === this.signal && !task.epoch.aborted && !task.run.aborted && now >= grant.grantedAt && now < grant.expiresAt;
    }
    return !this.disposed && this.getGrant() === grant && grant.mode === mode && !this.signal.aborted;
  }
  /** Called in Main after the native approval for this exact run. Never persisted or returned by getGrant(). */
  grantBackgroundTask(epoch: AbortSignal, run: AbortSignal): DesktopGrant | null {
    if (this.disposed || this.selected === "readonly" || epoch !== this.signal || epoch.aborted || run.aborted) return null;
    const grantedAt = Date.now();
    const grant = Object.freeze({ mode: "background" as const, grantedAt, expiresAt: grantedAt + DESKTOP_TASK_TIMEOUT_MS });
    this.backgroundTasks.set(grant, { epoch, run });
    return grant;
  }
  releaseBackgroundTask(grant: DesktopGrant) { this.backgroundTasks.delete(grant); }
  grant(mode: DesktopWriteMode, observed: DesktopGrant): DesktopGrant {
    if (this.disposed || (mode !== "background" && mode !== "foreground")) throw Error("INVALID_DESKTOP_MODE");
    if (mode !== this.selected || this.getGrant() !== observed) throw Error("STALE_DESKTOP_GRANT");
    if (this.active.mode === mode) return this.active;
    const grantedAt = Date.now();
    const next = Object.freeze({ mode, grantedAt, expiresAt: grantedAt + ttl,
      ...(mode === "foreground" ? { surface: "display" as const } : {}) });
    this.persist({ ...next, selectedMode: this.selected });
    clearTimeout(this.retry);
    this.invalidate();
    this.active = next;
    this.schedule();
    return next;
  }
  revoke(): DesktopGrant {
    this.invalidate();
    clearTimeout(this.retry);
    try {
      this.persist({ ...this.active, selectedMode: this.selected });
    } catch {
      this.retry = setTimeout(() => {
        if (!this.disposed && this.active.mode === "readonly") {
          try { this.revoke(); } catch { /* next durable retry already scheduled */ }
        }
      }, 1000);
      this.retry.unref?.();
      throw Error("DESKTOP_CONTROL_REVOKE_NOT_PERSISTED");
    }
    return this.active;
  }
  dispose() {
    if (this.retry && this.active.mode === "readonly") {
      clearTimeout(this.retry);
      try { this.persist({ ...this.active, selectedMode: this.selected }); } catch { /* IPC already warned that restart is unsafe. */ }
    }
    this.disposed = true;
    this.invalidate();
  }
  private invalidate() {
    clearTimeout(this.timer);
    this.active = readonly();
    const old = this.cancel;
    this.cancel = new AbortController();
    old.abort();
  }
  private schedule() {
    if (this.active.mode === "readonly") return;
    this.timer = setTimeout(() => {
      if (this.getGrant().mode !== "readonly") this.schedule();
    }, Math.max(1, this.active.expiresAt - Date.now()));
    this.timer.unref?.();
  }
}
