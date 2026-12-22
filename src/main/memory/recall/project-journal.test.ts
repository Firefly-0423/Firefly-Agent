import {expect,it} from "vitest";
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
import {projectKeyForWorkspaceRoot} from "../policy/project-scope";
it("CAS journal starts default-off, stays actor/project isolated, rejects stale revision and survives restart",async()=>{
 const f=recallFixture(),project=projectKeyForWorkspaceRoot("D:\\fixture");try{
 const read=(actorKey="actor-a")=>f.command("projectRead",{project,actorKey});const a=await read();expect(a).toMatchObject({revision:0,write:false,readProfile:null});
 const next={...a,revision:1,write:true,epoch:1,rootKey:"root-demo"};await f.command("projectCas",{project,previous:0,journal:next},"project1");f.reopen();
 expect(await read()).toEqual(next);expect((await read("actor-b")).write).toBe(false);
 await expect(f.command("projectCas",{project,previous:0,journal:next},"project2")).rejects.toThrow("MEMORY_PROJECT_STALE");
 await expect(f.command("projectCas",{project,previous:1,journal:{...next,revision:2,raw:"stdout"}},"project3")).rejects.toThrow();expect(await read()).toEqual(next);
 }finally{f.close()}
});