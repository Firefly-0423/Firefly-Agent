import {describe,it,expect,vi} from "vitest";
import path from "node:path";import os from "node:os";
import {dispatchToolCall} from "../loop/tool-dispatcher";
import {createGovernanceEngine} from "./governance-engine";
import {registerSkillTools} from "../../knowledge/skills/skill-tools";
import {toolRegistry} from "../../tooling/registry/tool-registry";
import {skillRegistry} from "../../knowledge/skills/skill-registry";
import type {ToolEffectKind} from "../../tooling/registry/tool-registry";
describe("P2-4 real governance closure",()=>{
 it("real optional child dispatch without an approval owner never runs an ask-worthy host Skill tool",async()=>{
   registerSkillTools();const id="p24-missing-owner";
   skillRegistry.register({id,name:id,description:"fixture",enabled:true,source:"user",bodyPath:"",dirPath:"",references:[],effectKind:"mutation"});
   try{for(const toolId of ["invoke_skill","read_skill_reference"]){
     const execute=vi.fn(async()=>"SHOULD_NOT_RUN"),def={...toolRegistry.getById(toolId)!,execute};
     const args=toolId==="invoke_skill"?{skill_id:id}:{skill_id:id,source:"body",ref:"SKILL.md"};
     const res=await dispatchToolCall({id:"c",name:toolId,arguments:JSON.stringify(args)},{tools:[def],state:{todoItems:[],uncertainEffects:[]},toolContext:{userQuery:"",mode:"work",fileAccessLevel:"full",allowedSkillIds:new Set([id])}});
     expect(res).toMatchObject({outcome:"not_executed",category:"permission_denied"});expect(execute).not.toHaveBeenCalled();
   }}finally{skillRegistry.unregister(id);}
 });
 for(const effect of ["read","verification","mutation","external_side_effect","unknown"] as ToolEffectKind[]){
  it("uses canonical Skill effect "+effect+" and never changes the target permission",async()=>{
   const id="p24-"+effect.replaceAll("_","-");registerSkillTools();
   skillRegistry.register({id,name:id,description:"fixture",enabled:true,source:"user",bodyPath:"",dirPath:"",references:[],effectKind:effect==="unknown"?undefined:effect});
   const classify=vi.fn(async()=>({verdict:"allow" as const})),ask=vi.fn(async()=>false);
   const eng=createGovernanceEngine({getCurrentLevel:()=>"full",autoModeClassifier:{enabled:true,classify},requestApprovalFn:ask,checkPermissionFn:vi.fn(async()=>({allowed:true}))});
   const scope={userQuery:"",mode:"work" as const,allowedSkillIds:new Set([id])};
   const common={runId:"p24",fileAccessLevel:"full" as const,toolContext:scope};
   try{
    const tool=toolRegistry.getById("invoke_skill")!;
    const res=await eng.authorize({...common,tool,args:{skill_id:id}});expect(classify.mock.calls[0]?.[0]).toMatchObject({tool:{effectKind:effect}});
    const strict=["mutation","external_side_effect","unknown"].includes(effect);expect(ask).toHaveBeenCalledTimes(strict?1:0);expect(res.allowed).toBe(!strict);
    const target={id:"write_fixture",name:"write",description:"fixture",risk:"fs-write" as const,effectKind:"mutation" as const,fileTargets:()=>[path.join(os.tmpdir(),".env")]};
    const blocked=await eng.authorize({...common,tool:target,args:{}});expect(blocked).toMatchObject({allowed:false,verdict:"deny"});
    const denied=await eng.authorize({...common,tool,args:{skill_id:{id}},approvals:"refuse"});expect(denied.allowed).toBe(false);
   }finally{skillRegistry.unregister(id);}
  });
 }
});