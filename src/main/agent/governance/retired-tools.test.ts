import {describe,it,expect,vi} from "vitest";
import path from "node:path";import os from "node:os";
import {dispatchToolCall} from "../loop/tool-dispatcher";
import {createGovernanceEngine} from "./governance-engine";
describe("retired host tool IDs",()=>{
 for(const id of ["invoke_skill","read_skill_reference"]) for(const effect of ["read","verification","mutation","external_side_effect","unknown"] as const) {
  it(id+" rejects stale definitions even for "+effect+" and a Full run",async()=>{
    const execute=vi.fn(async()=>"unexpected"),tool={id,name:id,description:"stale",inputSchema:{type:"object",properties:{}},enabled:true,effectKind:effect,execute};
    const context={userQuery:"",mode:"work" as const,fileAccessLevel:"full" as const};
    const result=await dispatchToolCall({id:"call",name:id,arguments:"{}"},{tools:[tool],state:{todoItems:[],uncertainEffects:[]},toolContext:context});
    expect(result).toMatchObject({outcome:"not_executed",category:"permission_denied"}); expect(execute).not.toHaveBeenCalled();
    const ask=vi.fn(async()=>true),classify=vi.fn(async()=>({verdict:"allow" as const}));
    const gov=createGovernanceEngine({getCurrentLevel:()=>"full",autoModeClassifier:{enabled:true,classify},requestApprovalFn:ask});
    const common={runId:"r",fileAccessLevel:"full" as const,toolContext:context};
    expect(await gov.authorize({...common,tool,args:{}})).toMatchObject({allowed:false,verdict:"deny"});
    expect(ask).not.toHaveBeenCalled();expect(classify).not.toHaveBeenCalled();
    const target={id:"write_fixture",name:"write",description:"fixture",risk:"fs-write" as const,effectKind:"mutation" as const,fileTargets:()=>[path.join(os.tmpdir(),".env")]};
    expect(await gov.authorize({...common,tool:target,args:{}})).toMatchObject({allowed:false,verdict:"deny"});
  });
 }
});
