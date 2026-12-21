import { createHash, randomUUID } from "node:crypto";
import type { DesktopGrant } from "../../../shared/desktop-control";
import type { DesktopControlGrant } from "./desktop-control-grant";
import { backgroundCommand, backgroundOutcome, items, MAX_ITEMS, type BackgroundCommand } from "./cua-protocol";
import { exactKeys, permittedTarget, permittedText, sensitive, type DesktopAction, type DesktopFrame, type DesktopOutcome, type DesktopTarget } from "./desktop-action";

/** Separate native ValuePattern lane; never delegated to the general input driver. */
export interface NativeBackgroundEditor {
  probe(target: DesktopTarget, signal: AbortSignal): Promise<readonly number[] | undefined>;
  insert(target: DesktopTarget, runtimeId: readonly number[], text: string, signal: AbortSignal): Promise<DesktopOutcome>;
}

export function isEditorRuntimeId(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length >= 2 && value.length <= 32
    && value.every(part => Number.isInteger(part) && part >= -0x80000000 && part <= 0x7fffffff);
}

function isDocumentCandidate(target: DesktopTarget, node: Record<string, unknown>): boolean {
  // The pinned driver does not emit automation_id, and does not emit a false
  // password flag for Document. Never substitute the label (may be a value)
  // for identity. Native UIA will attest the unique same-window control itself.
  return node.role === "Document" && node.enabled === true && node.in_web_content !== true && node.is_password !== true
    && !/^(?:Chrome_WidgetWin_|MozillaWindowClass)/i.test(target.windowClass)
    && (node.value === undefined || node.value === "")
    && Array.isArray(node.actions) && node.actions.includes("set_value")
    && !(typeof node.label === "string" && sensitive(node.label));
}

interface BackgroundPort {
  nativeEditor?: NativeBackgroundEditor;
  live(target: DesktopTarget, signal: AbortSignal): Promise<boolean>;
  observe(target: DesktopTarget, signal: AbortSignal): Promise<Record<string,unknown>>;
  write(command: BackgroundCommand, signal: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

const stableNodeKeys = new WeakMap<DesktopFrame, Map<string, string>>();

/** Main-process-only stable node identity for cross-frame stall detection; never exposed to model. */
export function getStableBackgroundNodeKey(frame: DesktopFrame, elementRef: string): string | undefined {
  return stableNodeKeys.get(frame)?.get(elementRef);
}

/** One owner per task. Only the last frame may be used, exactly once. */
export class BackgroundExecutor {
  private stop = new AbortController();
  private busy = false;
  private frame?: DesktopFrame;
  private owner?: { grant: DesktopGrant; target: DesktopTarget; identity: string; signal: AbortSignal };
  private elements = new Map<string, Record<string, unknown>>();
  private editors = new Map<string, readonly number[]>();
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
    this.editors.clear();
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
      const nodeKeys = new Map<string, string>();
      for (const n of nodes) {
        if (typeof n.element_token !== "string" || !Number.isSafeInteger(n.element_index)
          || n.element_token !== result.snapshot_id + ":" + n.element_index || refs.has(n.element_token)) throw Error("background_unavailable");
        refs.add(n.element_token);
      }
      const documents = nodes.filter(node => node.role === "Document");
      if (this.port.nativeEditor && documents.length === 1 && isDocumentCandidate(target,documents[0])) {
        const runtimeId = await this.port.nativeEditor.probe(target,this.owner.signal).catch(() => undefined);
        if (!this.valid(grant,target)) throw Error("background_unavailable");
        if (isEditorRuntimeId(runtimeId)) {
          const elementRef = randomUUID();
          this.editors.set(elementRef,[...runtimeId]);
          const docDigest = createHash("sha256").update(runtimeId.join(",")).digest("hex");
          nodeKeys.set(elementRef, `doc:${docDigest}`);
          frame.nodes.push({ role:"Document", name:"Document editor", elementRef, actions:["type"] });
        }
      }
      const labelOrdinals = new Map<string, number>();
      for (const n of nodes) {
        if (n.enabled !== true || (n.role !== "Button" && n.role !== "Edit") || (n.role === "Edit" && edits !== 1)) continue;
        const label = typeof n.label === "string" ? n.label.trim() : "";
        if (!label || sensitive(label) || label.length > 128 || (n.role === "Button" && label === n.value)) continue;
        const elementRef = randomUUID();
        this.elements.set(elementRef, n);
        const groupKey = `${n.role}|${label === n.value ? "" : label}`;
        const ordinal = labelOrdinals.get(groupKey) ?? 0;
        labelOrdinals.set(groupKey, ordinal + 1);
        const actions = Array.isArray(n.actions) ? [...n.actions].map(String).sort().join(",") : "";
        const digest = createHash("sha256").update(`${groupKey}|${actions}|#${ordinal}`).digest("hex");
        nodeKeys.set(elementRef, `node:${n.role}:${ordinal}:${digest}`);
        frame.nodes.push({ role:n.role, name:label === n.value ? "" : label, elementRef });
      }
      stableNodeKeys.set(frame, nodeKeys);
      this.deadline = Date.now() + 30_000;
      this.frame = frame;
      return frame;
    } finally { this.busy = false; }
  }
  async act(grant: DesktopGrant, target: DesktopTarget, frame: DesktopFrame, action: DesktopAction): Promise<DesktopOutcome> {
    if (!this.valid(grant,target)) return {state:"cancelled"};
    if (!this.owner || this.busy || !this.frame || frame !== this.frame || Date.now() >= this.deadline) return {state:"background_unavailable"};
    this.frame = undefined;
    const native = "elementRef" in action ? this.editors.get(action.elementRef) : undefined;
    const command = native ? undefined : backgroundCommand(target,action,"elementRef" in action ? this.elements.get(action.elementRef) : undefined);
    this.elements.clear();
    this.editors.clear();
    const editorText = native && action.kind === "type" && exactKeys(action, ["kind","elementRef","text"])
      && permittedText(action.text) ? action.text : undefined;
    const signal = this.owner.signal;
    const nativeEditor = this.port.nativeEditor;
    const write = native && editorText && nativeEditor
      ? () => nativeEditor.insert(target,native,editorText,signal)
      : command ? async () => backgroundOutcome(command,await this.port.write(command,signal)) : undefined;
    if (!write) return {state:"background_unavailable"};
    this.busy = true;
    try {
      const current = await this.port.live(target,signal).catch(()=>false);
      if (!current || !this.valid(grant,target)) return {state:"background_unavailable"};
      const result = await write();
      const outcome = this.valid(grant,target) ? result : {state:"unknown"} as const;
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
      this.editors.clear();
    }
    return this.closing;
  }
}
