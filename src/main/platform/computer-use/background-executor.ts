import { randomUUID } from "node:crypto";
import type { DesktopGrant } from "../../../shared/desktop-control";
import type { DesktopControlGrant } from "./desktop-control-grant";
import { backgroundCommand, backgroundOutcome, items, MAX_ITEMS, type BackgroundCommand } from "./cua-protocol";
import { permittedTarget, sensitive, type DesktopAction, type DesktopFrame, type DesktopOutcome, type DesktopTarget } from "./desktop-action";

interface BackgroundPort {
  live(target: DesktopTarget, signal: AbortSignal): Promise<boolean>;
  observe(target: DesktopTarget, signal: AbortSignal): Promise<Record<string,unknown>>;
  write(command: BackgroundCommand, signal: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

/** One owner per task. Only the last frame may be used, exactly once. */
export class BackgroundExecutor {
  private stop = new AbortController();
  private busy = false;
  private frame?: DesktopFrame;
  private owner?: { grant: DesktopGrant; target: DesktopTarget; identity: string; signal: AbortSignal };
  private elements = new Map<string, Record<string, unknown>>();
  private deadline = 0;
  private closing?: Promise<void>;
  constructor(private authority: DesktopControlGrant, private port: BackgroundPort) {}

  private valid(grant: DesktopGrant, target: DesktopTarget) {
    return this.authority.accepts(grant,"background") && !this.stop.signal.aborted && permittedTarget(target)
      && (!this.owner || (this.owner.grant === grant && this.owner.target === target && !this.owner.signal.aborted
        && this.owner.identity === JSON.stringify(target)));
  }
  async observe(grant: DesktopGrant, target: DesktopTarget): Promise<DesktopFrame> {
    if (this.busy || !this.valid(grant,target)) throw Error("background_unavailable");
    if (!this.owner) {
      const signal = AbortSignal.any([this.authority.signal, target.signal, this.stop.signal]);
      this.owner = { grant, target, signal, identity:JSON.stringify(target) };
      signal.addEventListener("abort", () => { void this.close().catch(() => {}); }, {once:true});
    }
    this.frame = undefined;
    this.elements.clear();
    this.busy = true;
    try {
      if (!await this.port.live(target,this.owner.signal) || !this.valid(grant,target)) throw Error("background_unavailable");
      const result = await this.port.observe(target,this.owner.signal);
      if (!this.valid(grant,target) || result.pid !== target.pid || result.window_id !== target.hwnd || result.degraded
        || typeof result.snapshot_id !== "string" || !/^s[0-9a-f]{8}$/.test(result.snapshot_id)) throw Error("background_unavailable");
      const nodes = items(result.elements);
      if (!nodes.length || nodes.length >= MAX_ITEMS || nodes.some(n => n.is_password === true || (n.role === "Edit" && n.is_password !== false))) {
        throw Error("background_unavailable");
      }
      const refs = new Set<string>();
      const edits = nodes.filter(n => n.role === "Edit").length;
      const frame: DesktopFrame = { snapshotId:randomUUID(), nodes:[] };
      for (const n of nodes) {
        if (typeof n.element_token !== "string" || !Number.isSafeInteger(n.element_index)
          || n.element_token !== result.snapshot_id + ":" + n.element_index || refs.has(n.element_token)) throw Error("background_unavailable");
        refs.add(n.element_token);
        if (n.enabled !== true || (n.role !== "Button" && n.role !== "Edit") || (n.role === "Edit" && edits !== 1)) continue;
        const label = typeof n.label === "string" ? n.label.trim() : "";
        if (!label || sensitive(label) || label.length > 128 || (n.role === "Button" && label === n.value)) continue;
        const elementRef = randomUUID();
        this.elements.set(elementRef, n);
        frame.nodes.push({ role:n.role, name:label === n.value ? "" : label, elementRef });
      }
      this.deadline = Date.now() + 30_000;
      this.frame = frame;
      return frame;
    } finally { this.busy = false; }
  }
  async act(grant: DesktopGrant, target: DesktopTarget, frame: DesktopFrame, action: DesktopAction): Promise<DesktopOutcome> {
    if (!this.valid(grant,target)) return {state:"cancelled"};
    if (!this.owner || this.busy || !this.frame || frame !== this.frame || Date.now() >= this.deadline) return {state:"background_unavailable"};
    this.frame = undefined;
    const command = backgroundCommand(target,action,"elementRef" in action ? this.elements.get(action.elementRef) : undefined);
    this.elements.clear();
    if (!command) return {state:"background_unavailable"};
    this.busy = true;
    try {
      const current = await this.port.live(target,this.owner.signal).catch(()=>false);
      if (!current || !this.valid(grant,target)) return {state:"background_unavailable"};
      const reply = await this.port.write(command,this.owner.signal);
      const outcome = this.valid(grant,target) ? backgroundOutcome(command,reply) : {state:"unknown"} as const;
      if (outcome.state !== "unknown") return outcome;
    } catch { /* Delivery uncertain. Do not replay or escalate. */ }
    finally { this.busy = false; }
    await this.close().catch(()=>{});
    return {state:"unknown"};
  }
  close(): Promise<void> {
    if (!this.closing) {
      // After rejection the port only probes its retained supervisor. The executor stays revoked.
      this.closing = Promise.resolve().then(()=>this.port.close()).catch(error=>{
        this.closing = undefined;
        throw error;
      });
      this.stop.abort();
      this.frame = undefined;
      this.elements.clear();
    }
    return this.closing;
  }
}
