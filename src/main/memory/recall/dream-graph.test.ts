import {afterEach,expect,it} from "vitest";
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
const fixtures:ReturnType<typeof recallFixture>[]=[];
afterEach(()=>{for(const f of fixtures.splice(0))f.close()});
it("only applies a panel action to the displayed fact, visibility and projection generation",async()=>{
 const f=recallFixture();fixtures.push(f);const a=await f.active(), ref={factId:a.factId!,revision:1};
 const data=await f.command("metadata",{factRefs:[ref]});const snap={generation:data.generation,projectionRevision:data.targets[0].projectionRevision,visibilityRevision:data.targets[0].visibilityRevision};
 f.advance(100);const prepare=(what:string)=>f.command("preview",{factRefs:[ref],action:what,panelSnapshot:snap});
 const p=await prepare("pin");await f.command("commit",{preview:p},"graph-pin");await expect(prepare("unpin")).rejects.toThrow("MEMORY_RECALL_STALE");
 const updated=await f.command("metadata",{factRefs:[ref]});expect(updated.targets[0]).toMatchObject({pinned:true,factRevision:1,visibility:"normal"});
});