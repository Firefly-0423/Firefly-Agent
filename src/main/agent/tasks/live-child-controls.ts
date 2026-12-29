import type { SideControlPatch, LiveTaskView, SideFileAccessLevel as Level } from "../../../shared/side-session-controls";
import type { TaskSessionStatus } from "../../../shared/task-session";

interface Target { taskId: string; childRunId: string }
export interface TaskParentScope { parentSessionId: string; workspaceRoot: string; parentFileAccessLevel: Level; bindingId?: string }
interface Source extends TaskParentScope, Target {
  mode?: "work" | "code"; agentId: string; description: string; modelProfileId: string; fileAccessLevel: Level;
  /** Logical workspace identity and current parent authorization, supplied only by Main. */
  current?: () => boolean;
  parentLevel?:()=>Level;
  roleFileAccessCeiling?: Level;
}
interface LiveRecord {
  source: Source; status: TaskSessionStatus; pending: SideControlPatch;
  model: string; level: Level; activeTools:Map<string,string>; known: (id:string)=>boolean;
  progress: { rounds:number;tools:number;completedTodos:number;totalTodos:number };
}
const unavailable = (): never => { throw new Error("SIDE_TASK_UNAVAILABLE"); };
const ranks: Record<Level, number> = {"read-only":0,"per-action":1,full:2};
export const minimumLevel = (a:Level,b:Level):Level => ranks[a]<=ranks[b]?a:b;
const recKey = (key:Target) => JSON.stringify([key.taskId,key.childRunId]);
function validPatch(p: SideControlPatch): boolean {
  if (!p || typeof p!=="object" || Array.isArray(p) || ![Object.prototype,null].includes(Object.getPrototypeOf(p))) return false;
  const keys=Reflect.ownKeys(p);
  return keys.length>0 && keys.every(key=>(key==="modelProfileId" || key==="fileAccessLevel") &&
    "value" in Object.getOwnPropertyDescriptor(p,key)!)
    && (!Object.hasOwn(p,"modelProfileId") || (typeof p.modelProfileId==="string" && p.modelProfileId.length>0 && p.modelProfileId.length<=256))
    && (!Object.hasOwn(p,"fileAccessLevel") || (typeof p.fileAccessLevel==="string" && Object.hasOwn(ranks,p.fileAccessLevel)));
}
/** Only active execution callbacks feed this view. Stored transcripts are never a source of live identity or authority. */
export class LiveChildControls {
  private readonly records = new Map<string,LiveRecord>();
  start(source: Source, known: (id:string)=>boolean) {
    const key=recKey(source);
    if(this.records.has(key)) return unavailable();
    const r:LiveRecord={source,known,activeTools:new Map(),status:"running",pending:{},model:source.modelProfileId,
      level:minimumLevel(minimumLevel(source.fileAccessLevel,source.parentFileAccessLevel),source.roleFileAccessCeiling ?? "full"), progress:{rounds:0,tools:0,completedTodos:0,totalTodos:0}};
    this.records.set(key,r);
    return {
      observe: (event:{kind:string;phase?:string;toolCallId?:string;toolName?:string})=>{
        if(event.phase==="start" && event.kind==="round") r.progress.rounds++;
        if(event.kind==="tool" && event.phase==="start"){
          r.progress.tools++;
          if(event.toolCallId && event.toolName && /^[\w.:-]{1,128}$/u.test(event.toolName))r.activeTools.set(event.toolCallId,event.toolName);
        }
        if(event.kind==="tool" && event.phase==="end" && event.toolCallId)r.activeTools.delete(event.toolCallId);
      },
      todos: (items:readonly {status:string}[])=>{
        r.progress.completedTodos=items.filter(i=>i.status==="completed").length;
        r.progress.totalTodos=items.length;
      },
      level: ()=>minimumLevel(r.level,r.source.parentLevel?.()??r.source.parentFileAccessLevel),
      requestedModel: ()=>r.pending.modelProfileId,
      currentModel: ()=>r.model,
      adoptModel: (id:string)=>{
        if(r.pending.modelProfileId!==id || r.status!=="running" || r.source.current?.()===false || !r.known(id))return unavailable();
        r.model=id;r.pending={};
      },
      finish: (status:Exclude<TaskSessionStatus,"running">)=>{
        r.status=status;r.pending={};r.activeTools.clear();
        const ended=[...this.records].filter(([,entry])=>entry.status!=="running");
        for(const [id] of ended.slice(0,Math.max(0,ended.length-32))) this.records.delete(id);
      },
    };
  }
  private resolve(scope:TaskParentScope,key:Target): LiveRecord {
    const r=this.records.get(recKey(key));
    if(!r || r.source.parentSessionId!==scope.parentSessionId || r.source.workspaceRoot!==scope.workspaceRoot
      || r.source.bindingId!==scope.bindingId || r.source.current?.()===false) return unavailable();
    return r;
  }
  status(scope: TaskParentScope,key:Target): LiveTaskView {
    const r=this.resolve(scope,key), cap=minimumLevel(minimumLevel(r.source.parentFileAccessLevel,scope.parentFileAccessLevel),r.source.parentLevel?.()??"full");
    return {...key,agentId:r.source.agentId,description:r.source.description,status:r.status,progress:{...r.progress,stage:r.status!=="running"?"done":r.activeTools.size?"tools":"model",activeTools:[...new Set(r.activeTools.values())]},
      controls:{...(r.source.mode?{mode:r.source.mode}:{}),modelProfileId:r.model,fileAccessLevel:minimumLevel(r.level,cap),parentFileAccessLevel:cap,
        ...(r.source.roleFileAccessCeiling?{roleFileAccessCeiling:r.source.roleFileAccessCeiling}:{}),workspaceBound:true,...(Object.keys(r.pending).length?{pending:{...r.pending}}:{})}};
  }
  configure(scope: TaskParentScope,key:Target,patch:SideControlPatch): LiveTaskView {
    const r=this.resolve(scope,key);
    if(r.status!=="running" || !validPatch(patch))return unavailable();
    if(patch.fileAccessLevel && ranks[patch.fileAccessLevel]>ranks[minimumLevel(minimumLevel(scope.parentFileAccessLevel,r.source.parentFileAccessLevel),r.source.parentLevel?.()??"full")])return unavailable();
    if(patch.fileAccessLevel && ranks[patch.fileAccessLevel]>ranks[r.source.roleFileAccessCeiling ?? "full"])return unavailable();
    if(patch.modelProfileId && !r.known(patch.modelProfileId))return unavailable();
    if(patch.fileAccessLevel)r.level=patch.fileAccessLevel;
    if(patch.modelProfileId) r.pending=patch.modelProfileId===r.model?{}:{modelProfileId:patch.modelProfileId};
    return this.status(scope,key);
  }
}
const byOwner=new WeakMap<object,LiveChildControls>();
export function getLiveChildControls(owner:object) {
  let live=byOwner.get(owner);
  if(!live){live=new LiveChildControls();byOwner.set(owner,live);}
  return live;
}
