import { spawn } from "node:child_process";
import { isEditorRuntimeId, type NativeBackgroundEditor } from "./background-executor";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { DesktopGrant } from "../../../shared/desktop-control";
import type { DesktopControlGrant } from "./desktop-control-grant";
import { setTimeout as wait } from "node:timers/promises";
import { exactKeys, permittedTarget, permittedText, type DesktopDisplay, type DesktopFrame,
  type DesktopOutcome, type ScreenAction, type ScreenTarget, type DesktopWindow, type DesktopWindowChoice } from "./desktop-action";

type Point = {x:number;y:number};
type Capture = { image:NonNullable<DesktopFrame["image"]>; binding:DesktopDisplay };
export class ForegroundCaptureFailure extends Error {
  constructor(readonly kind: "native_exchange" | "native_unavailable" | "capture_format" | "capture_binding" | "capture_encode") {
    super("foreground_unavailable");
  }
}
interface InputPort {
  capture(display:DesktopDisplay, signal:AbortSignal, lastClick?:Point):Promise<Capture>;
  send(binding:DesktopDisplay, action:ScreenAction, signal:AbortSignal):Promise<DesktopOutcome>;
  close():Promise<void>;
}

function validDisplay(d:DesktopDisplay) {
  return !!d && exactKeys(d,["left","top","width","height"])
    && [d.left,d.top,d.width,d.height].every(n=>Number.isSafeInteger(n) && Math.abs(n)<2**31)
    && d.width>0 && d.height>0 && d.width*d.height<=16_777_216;
}
function sameDisplay(d:DesktopDisplay, expected:DesktopDisplay) {
  return validDisplay(d) && d.left===expected.left && d.top===expected.top &&
    d.width===expected.width && d.height===expected.height;
}
const keyAliases = new Map([
  ["control","ctrl"],["control_l","ctrl"],["control_r","ctrl"],["shift_l","shift"],["shift_r","shift"],
  ["alt_l","alt"],["alt_r","alt"],["esc","escape"],["return","enter"],["pgup","pageup"],["pgdn","pagedown"],
]);
function canonicalScreenAction(action: ScreenAction): ScreenAction {
  if (action.kind!=="key" || typeof action.key!=="string" || action.key.length>32) return action;
  const key=action.key.toLowerCase().split("+").map(part=>{
    const value=part.trim();
    return keyAliases.get(value)??value;
  }).join("+");
  return {...action,key};
}
function admittedKey(key:string) {
  if(typeof key!=="string" || key.length>32)return false;
  const parts=key.toLowerCase().split("+");
  const base=parts.pop()!;
  if(base==="win")return !parts.length;
  if(!/^(?:[a-z0-9]|enter|escape|tab|space|backspace|left|right|up|down|home|end|pageup|pagedown|f(?:[1-9]|1[0-2]))$/.test(base))return false;
  if(parts.includes("win"))return parts.length===1 && (base==="e"||base==="d");
  if(new Set(parts).size!==parts.length || parts.some(m=>!["ctrl","shift","alt"].includes(m)))return false;
  return !(parts.includes("alt") && (base==="f4" || (base==="x" && parts.includes("shift"))))
    && !(parts.includes("ctrl") && (["c","x","v","enter"].includes(base) || (base==="escape" && parts.includes("shift"))));
}
// Limit image payloads without cropping the selected display. Coordinate units
// exposed to a model are always those of the encoded image, never Electron DIPs.
function imageSize(display:DesktopDisplay) {
  const scale=Math.min(1,1920/Math.max(display.width,display.height));
  return {width:Math.max(1,Math.round(display.width*scale)),height:Math.max(1,Math.round(display.height*scale))};
}
function physicalAction(action:ScreenAction,display:DesktopDisplay):ScreenAction {
  if(!("x" in action))return action;
  const {width,height}=imageSize(display);
  const scale=(n:number,from:number,to:number)=>from>1 ? Math.round(n*(to-1)/(from-1)) : 0;
  const x=(n:number)=>scale(n,width,display.width);
  const y=(n:number)=>scale(n,height,display.height);
  const point={x:x(action.x),y:y(action.y)};
  return action.kind==="drag"
    ? {...action,...point,toX:x(action.toX),toY:y(action.toY)}
    : {...action,...point};
}
function permittedScreenText(text:string) {
  // Only remove a validated web scheme for the shared path check. The final
  // letter in "https://" otherwise looks like a Windows drive ("s:/").
  if(typeof text!=="string" || text.length>1024)return false;
  const web=/^https?:\/\//i.exec(text);
  if(!web)return permittedText(text);
  const url=URL.parse(text);
  return !!url && !url.username && !url.password && permittedText(text.slice(web[0].length));
}
function validAction(a:ScreenAction,b:ReturnType<typeof imageSize>):boolean {
  const point=(x:number,y:number)=>Number.isSafeInteger(x) && Number.isSafeInteger(y) && x>=0 && x<b.width && y>=0 && y<b.height;
  switch(a.kind) {
    case "type": return exactKeys(a,["kind","text"]) && permittedScreenText(a.text);
    case "key": return exactKeys(a,["kind","key"]) && admittedKey(a.key);
    case "click": case "double_click": case "right_click": case "move": return exactKeys(a,["kind","x","y"]) && point(a.x,a.y);
    case "drag": return exactKeys(a,["kind","x","y","toX","toY"]) && point(a.x,a.y) && point(a.toX,a.toY);
    case "wheel": return exactKeys(a,["kind","x","y","delta"]) && point(a.x,a.y) && Number.isInteger(a.delta)
      && a.delta!==0 && Math.abs(a.delta)<=1200 && a.delta%120===0;
    default:return false;
  }
}

export class ForegroundExecutor {
  private stop = new AbortController();
  private owner?:{grant:DesktopGrant;target:ScreenTarget;display:DesktopDisplay;signal:AbortSignal};
  private current?:{frame:DesktopFrame;binding:DesktopDisplay;until:number};
  private busy=false;
  private closing?:Promise<void>;
  private settle=false;
  private lastClick?:Point;
  constructor(
    private authority:DesktopControlGrant,
    private port:InputPort,
    private clearBannerPath?: (display:DesktopDisplay, action:ScreenAction) => boolean,
  ) {}
  private valid(grant:DesktopGrant,target:ScreenTarget){
    return this.authority.accepts(grant,"foreground") && !this.stop.signal.aborted
      && !target.signal.aborted && target.validate() && validDisplay(target.display)
      && (!this.owner || (this.owner.target===target && this.owner.grant===grant && !this.owner.signal.aborted
        && sameDisplay(target.display,this.owner.display)));
  }
  async observe(grant:DesktopGrant,target:ScreenTarget):Promise<DesktopFrame>{
    if(this.busy || !this.valid(grant,target)) throw Error("foreground_unavailable");
    if(!this.owner) {
      const signal=AbortSignal.any([this.stop.signal,this.authority.signal,target.signal]);
      this.owner={grant,target,display:Object.freeze({...target.display}),signal};
      signal.addEventListener("abort",()=>{void this.close().catch(()=>{});},{once:true});
    }
    this.current=undefined;
    this.busy=true;
    try {
      const {display,signal}=this.owner;
      const capture=async()=>{
        if(!this.valid(grant,target))throw Error("foreground_unavailable");
        const {binding,image}=await this.port.capture(display,signal,this.lastClick);
        const expected=imageSize(display);
        if(!this.valid(grant,target) || !sameDisplay(binding,display) || expected.width!==image.width
          || expected.height!==image.height || !image.png.length) throw Error("foreground_unavailable");
        return image;
      };
      // Two identical frames mean settled. Animated UI gets the most recent sample,
      // never an unbounded wait, never another input.
      if(this.settle)await wait(120,undefined,{signal});
      let image=await capture();
      if(this.settle) {
        for(let i=0; i<2; i++) {
          await wait(90,undefined,{signal});
          const next=await capture();
          const stable=next.png.equals(image.png);
          image=next;
          if(stable) break;
        }
      }
      this.settle=false;
      this.lastClick=undefined;
      const frame:DesktopFrame={snapshotId:randomUUID(),image,nodes:[]};
      this.current={frame,binding:display,until:Date.now()+30_000};
      return frame;
    }finally{this.busy=false;}
  }
  async act(grant:DesktopGrant,target:ScreenTarget,frame:DesktopFrame,action:ScreenAction):Promise<DesktopOutcome>{
    if(!this.valid(grant,target))return {state:"cancelled"};
    const c=this.current;
    if(!c || !this.owner || this.busy || c.frame!==frame)return {state:"foreground_unavailable",reason:"snapshot_invalid"};
    this.current=undefined;
    if(Date.now()>=c.until)return {state:"foreground_unavailable",reason:"snapshot_expired"};
    const canonical=canonicalScreenAction(action);
    if(!validAction(canonical,imageSize(c.binding)))return {state:"foreground_unavailable",reason:"action_not_admitted"};
    this.busy=true;
    try{
      const physical=physicalAction(canonical,c.binding);
      if ("x" in physical && this.clearBannerPath) {
        let clear = false;
        try { clear = this.clearBannerPath(c.binding, physical) === true; } catch { /* No input without a clear path. */ }
        if (!clear) return {state:"foreground_unavailable",reason:"banner_path_blocked"};
        if (!this.valid(grant,target)) return {state:"cancelled"};
      }
      const outcome=await this.port.send(c.binding,physical,this.owner.signal);
      if(this.valid(grant,target) && outcome.state!=="unknown"){
        this.settle=outcome.state==="delivered" || outcome.state==="confirmed";
        if(this.settle && (physical.kind==="click" || physical.kind==="double_click" || physical.kind==="right_click"))this.lastClick={x:physical.x,y:physical.y};
        return outcome;
      }
    }catch{/* Completion may have raced cancellation: never replay. */}
    finally{this.busy=false;}
    await this.close().catch(()=>{});
    return {state:"unknown"};
  }
  close():Promise<void>{
    if(!this.closing){
      // Recheck proof after a deadline, never reopen the signal or replay the action.
      this.closing=Promise.resolve().then(()=>this.port.close()).catch(error=>{
        this.closing=undefined;
        throw error;
      });
      this.stop.abort();
      this.current=undefined;
    }
    return this.closing;
  }
}

function project({pid,hwnd,title,app,windowClass,processStart}:DesktopWindow):DesktopWindow{
  return {pid,hwnd,title,app,windowClass,processStart};
}
/** A single-use worker owns its key-down ledger. EOF or a stop line interrupts it.
 * Never kill an input worker mid-drag. Keep waiting for exit before indicating cleanup. */
class InputWorker implements InputPort {
  private shutdown=new AbortController();
  private running?:Promise<Buffer>;
  private releaseUnconfirmed=false;
  constructor(private binary:string){}
  private async exchange(request:{op:"windows"|"window_choices"|"foreground_window"|"restore_foreground_window"|"capture_display"|"act_display"|"uia_editor_probe"|"uia_editor_insert";[k:string]:unknown},stop:AbortSignal){
    const sendsInput = request.op === "act_display" || request.op === "uia_editor_insert";
    if(this.running || this.releaseUnconfirmed || process.platform!=="win32" || !path.isAbsolute(this.binary)
      || path.basename(this.binary)!=="firefly-desktop-input.exe" || !lstatSync(this.binary).isFile())throw Error("foreground_unavailable");
    const signal=AbortSignal.any([this.shutdown.signal,stop,AbortSignal.timeout(12_000)]);
    signal.throwIfAborted();
    this.running=new Promise<Buffer>((resolve,reject)=>{
      if(sendsInput)this.releaseUnconfirmed=true;
      const worker=spawn(this.binary,[],{stdio:["pipe","pipe","ignore"],shell:false,windowsHide:true,env:buildMinimalHelperEnv()});
      const chunks:Buffer[]=[];
      const cap=request.op==="capture_display" ? 64*1024*1024+4096 : 1024*1024;
      let size=0,failed=false;
      let releaseDeadline:ReturnType<typeof setTimeout>|undefined;
      const cancel=()=>{
        failed=true;
        // Cancellation goes to a dedicated reader, not the input thread.
        if(worker.stdin.writable)worker.stdin.end("stop\n");
        if(!sendsInput)worker.kill();
        else if(!releaseDeadline) {
          // A hung native worker can stall before the first input. Never report an
          // exit or allow another task while cleanup acknowledgement is missing.
          releaseDeadline=setTimeout(()=>reject(Error("desktop_release_unconfirmed")),1500);
        }
      };
      signal.addEventListener("abort",cancel,{once:true});
      worker.stdin.on("error",()=>{failed=true;});
      worker.on("error",()=>{failed=true;});
      worker.stdout.on("data",(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>cap){cancel();return;}
        chunks.push(chunk);
      });
      worker.on("close",code=>{
        clearTimeout(releaseDeadline);
        signal.removeEventListener("abort",cancel);
        let output=Buffer.concat(chunks);
        if(sendsInput){
          const [state,ack,...extra]=output.toString("utf8").trim().split(/\r?\n/);
          // Only this worker’s close event can discharge its own input ledger.
          this.releaseUnconfirmed=code!==0 || size>cap || extra.length!==0 || ack!=="released"
            || !(request.op === "uia_editor_insert" ? ["confirmed","unknown","unavailable"] : ["delivered","unknown","unavailable"]).includes(state);
          output=Buffer.from(state);
        }
        if(code!==0 || failed || this.releaseUnconfirmed || signal.aborted || !size)reject(Error("desktop_input_unconfirmed"));
        else resolve(output);
      });
      if(signal.aborted)cancel();
      else worker.stdin.write(JSON.stringify(request)+"\n");
    });
    try{return await this.running;}finally{this.running=undefined;}
  }
  async list(signal:AbortSignal):Promise<DesktopWindow[]>{
    const list:unknown=JSON.parse((await this.exchange({op:"windows"},signal)).toString("utf8"));
    if(!Array.isArray(list) || list.length>200)throw Error("foreground_unavailable");
    return list.map(project).filter(t=>permittedTarget({...t,signal,validate:()=>true}));
  }
  async listChoices(signal: AbortSignal): Promise<DesktopWindowChoice[]> {
    const list: unknown = JSON.parse((await this.exchange({op:"window_choices"},signal)).toString("utf8"));
    if (!Array.isArray(list) || list.length > 200) throw Error("background_unavailable");
    return list.flatMap((row: Partial<DesktopWindowChoice> | null) => {
      if (!row) return [];
      const w = row.window;
      if (!w || typeof w.title !== "string" || w.title.length > 4096 || typeof w.app !== "string"
          || typeof w.windowClass !== "string" || typeof w.processStart !== "string"
          || !permittedTarget({...w,signal,validate:()=>true})
          || !Number.isSafeInteger(row.x) || !Number.isSafeInteger(row.y)) return [];
      const candidate: DesktopWindowChoice = { window:project(w), x:row.x!, y:row.y! };
      if (typeof row.iconPath === "string" && row.iconPath.length <= 2048
          && /^[A-Z]:\\[^:]+\.exe$/iu.test(row.iconPath) && path.win32.normalize(row.iconPath) === row.iconPath
          && path.win32.basename(row.iconPath).toLowerCase() === w.app.toLowerCase()) candidate.iconPath = row.iconPath;
      return [candidate];
    });
  }
  async captureForeground(signal: AbortSignal): Promise<DesktopWindow | null> {
    const raw = (await this.exchange({ op: "foreground_window" }, signal)).toString("utf8").trim();
    if (!raw || raw === "null") return null;
    const w = JSON.parse(raw) as Partial<DesktopWindow> | null;
    if (!w || typeof w.title !== "string" || w.title.length > 4096 || typeof w.app !== "string"
        || typeof w.windowClass !== "string" || typeof w.processStart !== "string"
        || !permittedTarget({ ...(w as DesktopWindow), signal, validate: () => true })) return null;
    return project(w as DesktopWindow);
  }
  async captureForegroundPid(signal: AbortSignal): Promise<number | null> {
    const raw = (await this.exchange({ op: "foreground_window" }, signal)).toString("utf8").trim();
    if (!raw || raw === "null") return null;
    const w = JSON.parse(raw) as { pid?: unknown } | null;
    return w && Number.isSafeInteger(w.pid) && (w.pid as number) > 0 ? (w.pid as number) : null;
  }
  async restoreForeground(expectedCurrentPid: number, target: DesktopWindow, signal: AbortSignal): Promise<boolean> {
    if (!Number.isSafeInteger(expectedCurrentPid) || expectedCurrentPid <= 0
        || !permittedTarget({ ...target, signal, validate: () => true })) return false;
    const result = (await this.exchange({
      op: "restore_foreground_window",
      expected_current_pid: expectedCurrentPid,
      target: project(target),
    }, signal)).toString("utf8").trim();
    return result === "restored";
  }
  async probeEditor(target: DesktopWindow,signal: AbortSignal): Promise<readonly number[] | undefined> {
    const bytes = await this.exchange({op:"uia_editor_probe",target:project(target)},signal);
    if(bytes.length>512)return;
    try {
      const decoded: unknown = JSON.parse(bytes.toString("utf8"));
      return isEditorRuntimeId(decoded) ? decoded : undefined;
    } catch { return undefined; }
  }
  async insertEditor(target: DesktopWindow,runtimeId: readonly number[],text: string,signal: AbortSignal): Promise<DesktopOutcome> {
    const result = (await this.exchange({op:"uia_editor_insert",target:project(target),runtime_id:runtimeId,text},signal)).toString("utf8").trim();
    return result==="confirmed" ? {state:"confirmed",verification:"exact_text_readback"} : result==="unavailable"
      ? {state:"background_unavailable"} : {state:"unknown"};
  }
  async capture(display:DesktopDisplay,signal:AbortSignal,lastClick?:Point):Promise<Capture>{
    let bytes: Buffer;
    try { bytes = await this.exchange({op:"capture_display",display,lastClick},signal); }
    catch { signal.throwIfAborted(); throw new ForegroundCaptureFailure("native_exchange"); }
    // The native worker can decline a capture and still exit 0. Only an exact
    // enum is diagnostic; arbitrary native output must never reach Main logs.
    if (bytes.length <= 13 && /^unavailable\r?\n$/u.test(bytes.toString("utf8")))
      throw new ForegroundCaptureFailure("native_unavailable");
    const header=bytes.indexOf(10);
    if(header<1 || header>4096)throw new ForegroundCaptureFailure("capture_format");
    let binding: DesktopDisplay;
    try { ({ binding } = JSON.parse(bytes.toString("utf8",0,header)) as {binding:DesktopDisplay}); }
    catch { throw new ForegroundCaptureFailure("capture_format"); }
    if(!sameDisplay(binding,display))throw new ForegroundCaptureFailure("capture_binding");
    const {width,height}=binding;
    const bitmap=bytes.subarray(header+1);
    if(width*height*4!==bitmap.length)throw new ForegroundCaptureFailure("capture_format");
    const {nativeImage}=await import("electron");
    signal.throwIfAborted();
    try {
      const source=nativeImage.createFromBitmap(bitmap,{width,height,scaleFactor:1});
      const size=imageSize(binding);
      const encoded=size.width===width && size.height===height ? source : source.resize({...size,quality:"good"});
      const actual=encoded.getSize();
      if(actual.width!==size.width || actual.height!==size.height)throw Error("foreground_unavailable");
      return {binding,image:{...size,png:encoded.toPNG()}};
    } catch { throw new ForegroundCaptureFailure("capture_encode"); }
  }
  async send(binding:DesktopDisplay,action:ScreenAction,signal:AbortSignal):Promise<DesktopOutcome>{
    const result=(await this.exchange({op:"act_display",binding,action,tag:0},signal)).toString("utf8").trim();
    return result==="delivered"?{state:"delivered"}:result==="unavailable"
      ?{state:"foreground_unavailable",reason:"native_guard_rejected"}:{state:"unknown"};
  }
  async close(){
    this.shutdown.abort();
    if(this.running)await this.running.catch(()=>{});
    if(this.releaseUnconfirmed)throw Error("desktop_release_unconfirmed");
  }
}
export function createNativeBackgroundEditor(binaryPath: string): NativeBackgroundEditor & { close(): Promise<void> } {
  const worker = new InputWorker(binaryPath);
  return {
    probe: (target,signal) => worker.probeEditor(target,signal),
    insert: (target,runtimeId,text,signal) => worker.insertEditor(target,runtimeId,text,signal),
    close: () => worker.close(),
  };
}
export function listDesktopWindows(binaryPath:string,signal:AbortSignal):Promise<DesktopWindow[]>{
  return new InputWorker(binaryPath).list(signal);
}
export function listDesktopWindowChoices(binaryPath:string,signal:AbortSignal):Promise<DesktopWindowChoice[]> {
  return new InputWorker(binaryPath).listChoices(signal);
}
export function captureForegroundWindow(binaryPath: string, signal: AbortSignal): Promise<DesktopWindow | null> {
  return new InputWorker(binaryPath).captureForeground(signal);
}
export function captureForegroundWindowPid(binaryPath: string, signal: AbortSignal): Promise<number | null> {
  return new InputWorker(binaryPath).captureForegroundPid(signal);
}
export function restoreForegroundWindow(
  binaryPath: string,
  expectedCurrentPid: number,
  target: DesktopWindow,
  signal: AbortSignal,
): Promise<boolean> {
  return new InputWorker(binaryPath).restoreForeground(expectedCurrentPid, target, signal);
}
export function createForegroundExecutor(options:{
  binaryPath:string;
  authority:DesktopControlGrant;
  clearBannerPath?: (display:DesktopDisplay, action:ScreenAction) => boolean;
}){
  return new ForegroundExecutor(options.authority,new InputWorker(options.binaryPath),options.clearBannerPath);
}
