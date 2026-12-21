import { describe, expect, it } from "vitest";
import { createDisclosureCatalog, type DisclosureEpoch } from "./disclosure-catalog";
import type { ToolDefinition } from "./tool-registry";

const tools = (count: number) => Array.from({length:count},(_,i):ToolDefinition=>({
  id:"plugin_docs__read_"+String(i).padStart(2,"0"),name:"read",description:"🪴".repeat(80),enabled:true,
  pluginMeta:{pluginId:"dev.firefly.docs",pluginName:"Documents",toolName:"read_"+i},
  inputSchema:{type:"object",properties:{documentPath:{type:"string"}},required:["documentPath"]},
  effectKind:"read",execute:async()=>"read"
}));
const profile={frontier:true,local:false};
describe("external disclosure",()=>{
  it.each([[15,true,false,false],[16,true,false,true],[16,false,false,false],[16,true,true,false]] as const)(
    "%i active external tools / frontier %s / local %s: progressive %s",(count,frontier,local,want)=>{
      const list=tools(count);const catalog=createDisclosureCatalog(list,{frontier,local});
      expect(catalog.progressive).toBe(want);
      expect(catalog.advertise(list).map(x=>x.id)).toEqual(want?["mcp_call_tool","mcp_load_schema","mcp_search_tools"]:list.map(x=>x.id));
    });
  it("excludes already revoked tools even from the first index and the 15/16 decision",()=>{
    const defs=tools(16),admitted=defs.slice(0,15);
    const c=createDisclosureCatalog(defs,{...profile,currentScopedTools:()=>admitted});
    expect(c.progressive).toBe(false);expect(c.epoch.entries.map(x=>x.toolId)).not.toContain(defs[15].id);
    expect(c.advertise(defs)).toEqual(admitted);
  });
  it("does not re-open an observed revoked scope member before a fresh epoch",()=>{
    const defs=tools(16);let live=defs;const opts={...profile,currentScopedTools:()=>live};
    const c=createDisclosureCatalog(defs,opts),id=defs[0].id,ref=c.load({toolId:id}).schemaRef;
    live=defs.slice(1);expect(c.resolve({schemaRef:ref,args:{}})).toHaveProperty("error");
    live=defs;expect(c.load({toolId:id})).toHaveProperty("error");
    expect(createDisclosureCatalog(defs,opts,c.epoch).load({toolId:id})).toHaveProperty("error");
    expect(createDisclosureCatalog(defs,opts).load({toolId:id}).schemaRef).toBeTruthy();
  });
  it("bounds output, paginates deterministically, and exposes actual concise/detailed presentations",()=>{
    const c=createDisclosureCatalog(tools(55).reverse(),profile);
    const brief=c.search({query:"",response_format:"concise"});const full=c.search({query:"",response_format:"detailed"});
    expect(brief.tools).toHaveLength(20);expect(brief.nextOffset).toBe(20);
    expect(brief.tools?.[0]).toEqual({toolId:"plugin_docs__read_00"});expect(full.tools?.[0].summary).toBeTruthy();
    expect(c.search({query:"",offset:40}).tools).toHaveLength(15);
    expect(c.search({query:"",response_format:"anything"}).error?.example).toEqual({name:"mcp_search_tools",arguments:{query:""}});
  });
  it("retains the original directly advertised table when a 16th external tool arrives in that epoch",()=>{
    const original=tools(15);
    const a=createDisclosureCatalog(original,profile);
    const next=[...original,tools(16)[15]];
    const b=createDisclosureCatalog(next,profile,a.epoch);
    expect(b.advertise(next).map(x=>x.id)).toEqual(original.map(x=>x.id));
    expect(b.available(next[15].id)).toBeUndefined();
  });
  it("keeps additions outside a frozen epoch and rejects references after revoke and in another scope",()=>{
    const list=tools(16); let alive=true;list[0].isAvailable=()=>alive;
    const a=createDisclosureCatalog(list,profile);
    const found=a.search({query:"read_00"}); expect(found.tools?.map(x=>x.toolId)).toEqual([list[0].id]);
    expect(Array.from(found.tools![0].summary!)).toHaveLength(60);
    const loaded=a.load({toolId:list[0].id});expect(loaded.inputSchema).toEqual(list[0].inputSchema);
    const call={schemaRef:loaded.schemaRef,args:{documentPath:"/work/notes.md"}};
    expect(a.resolve(call)).toMatchObject({target:list[0],args:call.args});
    const other=createDisclosureCatalog(list,profile);expect(other.resolve(call)).toMatchObject({error:{code:"schema_reference_invalid"}});
    const substituted=createDisclosureCatalog([{...list[0]},...list.slice(1)],profile,a.epoch);
    expect(substituted.search({query:"read_00"}).tools).toEqual([]);
    const next=createDisclosureCatalog([...list,tools(17)[16]],profile,a.epoch as DisclosureEpoch);
    expect(next.search({query:"read_16"}).tools).toEqual([]);
    alive=false;expect(a.resolve(call)).toMatchObject({error:{code:"schema_reference_invalid"}});
    expect(a.search({query:"read_00"}).tools).toEqual([]);
    expect(a.recommend(["dev.firefly.docs"]).some(x=>x.toolId===list[0].id)).toBe(false);
  });
});
