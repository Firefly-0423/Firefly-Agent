import {expect,it} from "vitest";
import {createRepairCapture,type RepairCandidate} from "./project-repair-capture";
const binding={accountKey:"acct",actorKey:"actor",projectKey:"p",workspaceRootKey:"root",sessionKey:"s",runId:"r"};
const failed={stepId:"step.test",type:"test" as const,cwd:"root",passed:false,exitCode:1,timedOut:false,skipped:false};
function fixture(){
  const saved:RepairCandidate[]=[];let current="before",active=true;
  const cap=createRepairCapture({binding,isCurrent:()=>active,acceptsDirectory:r=>r==="root",
    sample:()=>({stamp:current,identity:"id"}),enqueue:row=>{saved.push(row)}});
  return { cap,saved,set(v:string){current=v},revoke(){active=false},
    fail(id:string){cap.beginVerification(id,"test","root","exact-plan")?.(failed)},
    fix(id:string){cap.beginWrite(id);cap.changedFile(id,"src/a.ts","id:after","after","typed-literal")},
    ok(id:string,recipe="exact-plan"){return cap.beginVerification(id,"test","root",recipe)}};
}
it("binds a genuine same-plan pass to exactly three durable host pairs before queueing",()=>{
  const f=fixture(),{cap,saved}=f;
  expect(cap.committed("fake","run_verification")).toBe(false);
  f.fail("bad");cap.committed("bad","run_verification");f.set("after");f.fix("fix");cap.committed("fix","write_file");
  f.ok("ok")?.({...failed,passed:true,exitCode:0});expect(saved).toEqual([]);expect(cap.committed("ok","mcp_fake")).toBe(false);
  f.ok("different","other-plan")?.({...failed,passed:true,exitCode:0});cap.committed("different","run_verification");
  expect(saved).toHaveLength(0);
  f.ok("correct")?.({...failed,passed:true,exitCode:0});expect(cap.committed("correct","run_verification")).toBe(true);
  expect(saved[0].row.binding).toMatchObject({...binding,callId:"correct",repairFingerprint:"id:after"});
  expect(cap.committed("correct","run_verification")).toBe(false);expect(saved).toHaveLength(1);
});
it("does not queue on changed after-image, a skipped exit or revoked project grant",()=>{
  const f=fixture(),{cap,saved}=f;f.fail("1");f.set("after");f.fix("2");cap.committed("2","write_file");cap.committed("1","run_verification");
  f.ok("3")?.({...failed,passed:true,exitCode:0});expect(cap.committed("3","run_verification")).toBe(false);
  f.fix("4");cap.committed("4","write_file");const changed=f.ok("5");f.set("new");
  changed?.({...failed,passed:true,exitCode:0});cap.committed("5","run_verification");
  f.set("after");f.ok("6")?.({...failed,passed:true,exitCode:0,skipped:true});cap.committed("6","run_verification");
  f.ok("7")?.({...failed,passed:true,exitCode:0});f.revoke();cap.committed("7","run_verification");
  expect(saved).toEqual([]);
});
