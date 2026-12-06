import { randomUUID } from "node:crypto";
import type { ActionTarget, Application, ComputerUseDriver, DriverProbe, DriverReason,
  DriverResult, DriverSession, Observation, StopReport, Window } from "./driver";

/** Internal backend boundary. Keys never leave the platform driver. */
export interface DriverBackend {
  onInvalidated?: (reason: DriverReason) => void;
  probe(signal: AbortSignal): Promise<DriverProbe>;
  applications(signal: AbortSignal): Promise<{ key: string; name: string; running: boolean }[]>;
  windows(signal: AbortSignal): Promise<{ key: string; title: string }[]>;
  observe(key: string, signal: AbortSignal): Promise<{ role: string; name: string }[]>;
  /** Test double only. Production backends never implement simulated delivery. */
  simulateAction?: () => DriverResult<void>;
  close(options?: { immediate?: boolean }): Promise<
    boolean | { processExited: boolean; processTreeReaped?: boolean; remainingProcessName?: string }
  >;
}
export class DriverFault extends Error {
  constructor(readonly reason: DriverReason) { super(reason); }
}
const rejected = (reason: DriverReason): DriverResult<never> => ({ state: "rejected-not-delivered", reason });

export class SessionDriver implements ComputerUseDriver {
  private generation = 1;
  private windows = new Map<string, string>();
  private session?: DriverSession & { key: string };
  private snapshot?: Observation;
  private pending?: AbortController;
  private stopping?: Promise<StopReport>;

  constructor(private readonly backend: DriverBackend) {
    backend.onInvalidated = reason => { this.invalidate(reason); };
  }
  private invalidate(reason: DriverReason = "cancelled") {
    this.generation++;
    this.windows.clear();
    this.session = undefined;
    this.snapshot = undefined;
    this.pending?.abort(new DriverFault(reason));
  }
  private valid(session: DriverSession) {
    return this.session?.sessionRef === session.sessionRef && session.generation === this.generation;
  }
  private async run<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<DriverResult<T>> {
    if (signal?.aborted) return rejected("cancelled");
    if (this.pending || this.stopping) return rejected("busy");
    const controller = new AbortController();
    this.pending = controller;
    const generation = this.generation;
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    let rejectAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(controller.signal.reason instanceof DriverFault
        ? controller.signal.reason : new DriverFault("cancelled"));
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    try {
      const result = await Promise.race([work(controller.signal), cancelled]);
      if (controller.signal.aborted || generation !== this.generation) return { state: "unknown", reason: "cancelled" };
      return { state: "confirmed", value: result };
    } catch (error) {
      // Once a request starts, transport failure/cancellation cannot prove non-delivery.
      if (error instanceof DriverFault && error.reason === "protocol-error") await this.close();
      return { state: "unknown", reason: error instanceof DriverFault ? error.reason : "protocol-error" };
    } finally {
      signal?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", rejectAbort);
      if (this.pending === controller) this.pending = undefined;
      if (controller.signal.aborted && generation === this.generation) await this.close();
    }
  }
  probe(signal?: AbortSignal) { return this.run(signal, s => this.backend.probe(s)); }
  listApplications(signal?: AbortSignal): Promise<DriverResult<Application[]>> {
    return this.run(signal, async s => (await this.backend.applications(s)).map(app => ({
      appRef: randomUUID(), name: app.name, running: app.running,
    })));
  }
  listWindows(signal?: AbortSignal): Promise<DriverResult<Window[]>> {
    return this.run(signal, async s => {
      const windows = await this.backend.windows(s);
      if (s.aborted) throw new DriverFault("cancelled");
      const previousRefs = new Map([...this.windows].map(([ref, key]) => [key, ref]));
      this.windows.clear();
      if (this.session && !windows.some(window => window.key === this.session!.key)) {
        this.session = undefined;
        this.snapshot = undefined;
      }
      return windows.map(window => {
        const windowRef = previousRefs.get(window.key) ?? randomUUID(); this.windows.set(windowRef, window.key);
        return { windowRef, title: window.title };
      });
    });
  }
  async open(target: { windowRef: string }, signal?: AbortSignal): Promise<DriverResult<DriverSession>> {
    if (signal?.aborted) return rejected("cancelled");
    if (this.pending || this.stopping) return rejected("busy");
    const key = this.windows.get(target.windowRef);
    if (!key) return rejected("stale-reference");
    this.snapshot = undefined;
    this.session = { sessionRef: randomUUID(), generation: this.generation, key };
    return { state: "confirmed", value: { sessionRef: this.session.sessionRef, generation: this.generation } };
  }
  observe(session: DriverSession, signal?: AbortSignal): Promise<DriverResult<Observation>> {
    if (!this.valid(session)) return Promise.resolve(rejected("stale-reference"));
    const key = this.session!.key;
    return this.run(signal, async s => {
      this.snapshot = undefined;
      const nodes = await this.backend.observe(key, s);
      if (s.aborted || !this.valid(session)) throw new DriverFault("cancelled");
      this.snapshot = { snapshotId: randomUUID(), nodes: nodes.map(node => ({ ...node, elementRef: randomUUID() })) };
      return structuredClone(this.snapshot);
    });
  }
  private action(target: ActionTarget, signal?: AbortSignal): DriverResult<void> {
    if (signal?.aborted) return rejected("cancelled");
    if (!this.valid(target) || target.snapshotId !== this.snapshot?.snapshotId
      || target.permit.generation !== this.generation
      || !this.snapshot.nodes.some(node => node.elementRef === target.elementRef)) return rejected("stale-reference");
    if (this.pending || this.stopping) return rejected("busy");
    if (this.backend.simulateAction) {
      this.snapshot = undefined;
      return this.backend.simulateAction();
    }
    return rejected("safety-not-validated");
  }
  async click(target: ActionTarget, signal?: AbortSignal) { return this.action(target, signal); }
  async typeText(target: ActionTarget & { text: string }, signal?: AbortSignal) { return this.action(target, signal); }
  async pressKey(target: ActionTarget & { key: string }, signal?: AbortSignal) { return this.action(target, signal); }
  async scroll(target: ActionTarget & { direction: "up" | "down" | "left" | "right"; amount: number }, signal?: AbortSignal) { return this.action(target, signal); }
  async captureWindow(session: DriverSession): Promise<DriverResult<{ mimeType: "image/png"; pixels: Uint8Array }>> {
    return rejected(this.valid(session) ? "unsupported" : "stale-reference");
  }
  async cancel() { await this.close(); }
  close(options?: { immediate?: boolean }): Promise<StopReport> {
    if (this.stopping) {
      if (options?.immediate) {
        return this.backend.close({ immediate: true }).then(outcome => {
          const processExited = typeof outcome === "boolean" ? outcome : outcome.processExited;
          const processTreeReaped = typeof outcome === "boolean" ? false : Boolean(outcome.processTreeReaped);
          const remainingProcessName = typeof outcome === "boolean" ? undefined : outcome.remainingProcessName;
          return {
            generation: this.generation,
            processExited,
            processTreeReaped,
            ...(remainingProcessName ? { remainingProcessName } : {}),
          };
        });
      }
      return this.stopping;
    }
    this.invalidate(); // Revoke synchronously, before awaiting process cleanup.
    this.stopping = this.backend.close(options).then(outcome => {
      const processExited = typeof outcome === "boolean" ? outcome : outcome.processExited;
      const processTreeReaped = typeof outcome === "boolean" ? false : Boolean(outcome.processTreeReaped);
      const remainingProcessName = typeof outcome === "boolean" ? undefined : outcome.remainingProcessName;
      return {
        generation: this.generation,
        processExited,
        processTreeReaped,
        ...(remainingProcessName ? { remainingProcessName } : {}),
      };
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
  emergencyStop() { return this.close({ immediate: true }); }
}
