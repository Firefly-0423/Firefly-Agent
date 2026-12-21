import {afterEach,expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
import {DEFAULT_RECALL_POLICY} from "./recall-decay";
const items:ReturnType<typeof recallFixture>[]=[];
function fixture(){const f=recallFixture();items.push(f);return f}
afterEach(()=>{for(const f of items.splice(0))f.close()});
it("pages the durable actor cursor one owner at a time, resumes after reopen, and never mutates truth in dry-run",async()=>{
 const f=fixture();await f.active();await f.active("I prefer powershell");const before=await f.policy.recall(f.actor);
 const page=()=>f.command("dreamPage",{limit:1});const a=await page();expect(a).toMatchObject({scanned:1,more:true,archived:0});f.reopen();
 const b=await page();expect(b.scanned).toBe(1);expect(b.archived).toBe(0);const c=await page();expect(c.more).toBe(false);expect(await f.policy.recall(f.actor)).toEqual(before);
});
it("protects current supports and never restores a forgotten or pinned fact on a later sweep",async()=>{
 const f=fixture(),a=await f.active();const page=()=>f.command("dreamPage",{limit:4});await page();
 const r={factId:a.factId!,revision:1};const p=await f.command("preview",{factRefs:[r],action:"pin"});await f.command("commit",{preview:p},"pin-page");
 await f.command("configure",{policy:{...DEFAULT_RECALL_POLICY,version:"page-live",maintenanceMode:"enabled"}},"page-policy");
 f.advance(100*86400000);expect((await page()).archived).toBe(0);await f.policy.act(f.actor,await f.policy.event(f.actor,{kind:"forget",nonce:randomUUID(),...r}));f.reopen();expect((await page()).archived).toBe(0);expect((await f.command("rank")).items).toEqual([]);
});
it("does not accept unbounded pages and does not expose another actor's rows",async()=>{
 const f=fixture();await f.active();await expect(f.command("dreamPage",{limit:17})).rejects.toThrow();
 const other=await f.command("dreamPage",{limit:1,actorKey:"other"});expect(other).toEqual({more:true,scanned:1,candidates:0,archived:0});expect(JSON.stringify(other)).not.toContain("bash");
});