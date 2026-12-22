import {expect,it} from "vitest";
import {createRepairCapture} from "./project-repair-capture";
const input={accountKey:"acct",actorKey:"actor",projectKey:"p",workspaceRootKey:"root",sessionKey:"s",runId:"r"};
const failed={stepId:"step.test",type:"test" as const,cwd:"root",passed:false,exitCode:1,timedOut:false,skipped:false};
it("requires a real failure, changed repair, passing recheck and durable exact three pairs, not result text",async()=>{
 let version="before",active=true;const saved:any[]=[];const cap=createRepairCapture({binding:input,isCurrent:()=>active,stamp:async()=>version,persist:async row=>{saved.push(row)}});
 expect(await cap.committed("fake","run_verification")).toBe(false);
 const f=await cap.beginVerification("bad","test","root","exact-plan");await f?.(failed);await cap.committed("bad","run_verification");
 version="after";await cap.changedFile("fix","src/a.ts","before","after");
 await cap.committed("fix","write_file");const ok=await cap.beginVerification("ok","test","root","exact-plan");
 await ok?.({...failed,passed:true,exitCode:0});expect(saved).toEqual([]);expect(await cap.committed("ok","mcp_fake")).toBe(false);
 const changedRecipe=await cap.beginVerification("different-test-plan","test","root","other-plan");
 await changedRecipe?.({...failed,passed:true,exitCode:0});await cap.committed("different-test-plan","run_verification");expect(saved).toHaveLength(0);
 const again=await cap.beginVerification("ok2","test","root","exact-plan");await again?.({...failed,passed:true,exitCode:0});
 expect(await cap.committed("ok2","run_verification")).toBe(true);expect(saved[0].row.binding).toMatchObject({...input,callId:"ok2",repairFingerprint:"after"});
 expect(await cap.committed("ok2","run_verification")).toBe(false);expect(saved).toHaveLength(1);
});
it("revocation, changed version, skipped result, or change before failed call is committed never issue evidence",async()=>{
 let live=true,v="A";const out:unknown[]=[];const c=createRepairCapture({binding:input,isCurrent:()=>live,stamp:async()=>v,persist:async x=>{out.push(x)}});
 const fail=await c.beginVerification("1","test","root","exact-plan");await fail?.(failed);await c.changedFile("2","src/b.ts","old","A");await c.committed("2","write_file");await c.committed("1","run_verification");
 const ok=await c.beginVerification("3","test","root","exact-plan");await ok?.({...failed,passed:true,exitCode:0});await c.committed("3","run_verification");
 await c.changedFile("4","src/b.ts","old","A");await c.committed("4","write_file");
 const changed=await c.beginVerification("5","test","root","exact-plan");v="B";await changed?.({...failed,passed:true,exitCode:0});await c.committed("5","run_verification");
 v="A";const skip=await c.beginVerification("6","test","root","exact-plan");await skip?.({...failed,passed:true,exitCode:0,skipped:true});await c.committed("6","run_verification");
 const revoke=await c.beginVerification("7","test","root","exact-plan");await revoke?.({...failed,passed:true,exitCode:0});live=false;await c.committed("7","run_verification");expect(out).toEqual([]);
});