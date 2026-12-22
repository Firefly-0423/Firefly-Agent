import { describe, it, expect, vi } from "vitest";
const leaf=vi.hoisted(()=>vi.fn(async()=>["sensitive-placeholder"]));
vi.mock("../../knowledge/rag/index",()=>({searchMemory:leaf}));
import { toolRegistry } from "../../tooling/registry/tool-registry";
import "./legacy-memory-tools";
import type { ToolContext } from "../../tooling/registry/tool-context";
describe("the optional imported-document adapter has real runtime authority, not a mode hint",()=>{
 it.each(["work","code"] as const)("never discloses the optional vector tool in %s, even with an old explicit override",mode=>{
  expect(toolRegistry.getEnabledToolsForMode(mode,{imported_docs:{[mode]:true}}).some(x=>x.id==="imported_docs")).toBe(false);
 });
 it.each(["work","code","chat",undefined] as const)("without a live host source, %s cannot retrieve global imports",async mode=>{
  leaf.mockClear();const definition=toolRegistry.getById("imported_docs")!;
  const ctx:ToolContext={userQuery:"find a quote",mode};
  let out="";try{out=await definition.execute({query:"a quote"},ctx);}catch(e){out=String(e);}
  expect(leaf).not.toHaveBeenCalled();expect(out).not.toContain("sensitive-placeholder");
 });
});
