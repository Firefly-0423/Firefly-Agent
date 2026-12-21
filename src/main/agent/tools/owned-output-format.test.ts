import { beforeAll, describe, expect, it, vi } from "vitest";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import { registerCodeGitTools } from "./git-tools";
import { registerAstGrepTools } from "./ast-grep-tools";
import { registerRecallHistoryTool } from "./history-tools";
import { registerLspTool } from "./lsp-tool";
import { registerObsidianTools } from "../../knowledge/workspace/obsidian/obsidian-tools";
import "./built-in-tools";
import { tmpdir } from "node:os";

const defs = new Map<string, ToolDefinition>();
const capture = { register: (d: ToolDefinition) => { defs.set(d.id,d); } };
const ctx = { mode: "code" as const, userQuery: "", conversationId: "fixture", resolvedWorkspaceRoot: tmpdir() };
const log = vi.fn(async (_context, query) => Array.from({length: query.maxCount ?? 20}, (_,i)=>({ hash: "hash"+i, author: "author", date: "d", message:"title" })));
const status = vi.fn(async () => ({ state:"ready", lines:{ partial:true }, summary:{modified:45}, files:Array.from({length:45},(_,i)=>({path:"f"+i})), branch:{current:"dev", branches:["dev"]}}));
const lsp = vi.fn(async () => ({ serverId:"s",operation:"workspaceSymbol" as const,workspaceRoot:ctx.resolvedWorkspaceRoot,
  items:Array.from({length:40},(_,i)=>({name:"item"+i, opaque:i})),message:"message" }));
beforeAll(()=>{
  registerCodeGitTools({log, getStatusForSession: status} as never, capture); registerLspTool({execute:lsp},capture);
  registerAstGrepTools(); registerObsidianTools(); registerRecallHistoryTool();
});
const owned=(id:string)=>defs.get(id)??toolRegistry.getById(id)!;
const large = ["git_status","git_diff","git_log","ast_grep_search","lsp","web_search","user_memory","read_memory","imported_docs","recall_history",
 "obsidian_list_files","obsidian_search","obsidian_read_file","obsidian_read_section"];
describe("explicitly owned high-volume read contracts",()=>{
 it.each(large)("%s publishes the enum and supplies a valid model-facing correction before its handler",async id=>{
   const definition=owned(id);
   expect(definition.inputSchema.properties.response_format).toMatchObject({enum:["concise","detailed"]});
   const output=JSON.parse(await definition.execute({response_format:"nope"}));
   expect(output).toMatchObject({success:false,retryable:false,cause:expect.stringMatching(/concise.*detailed/),example:{name:id,arguments:{response_format:"concise"}}});
   for(const field of definition.inputSchema.required??[]) expect(output.example.arguments).toHaveProperty(field);
 });
 it("preserves typed incomplete stats, file counts and the legacy status in detailed mode",async()=>{
   const d=owned("git_status"); const full=await d.execute({},ctx);
   expect(await d.execute({response_format:"detailed"},ctx)).toBe(full);
   const c=JSON.parse(await d.execute({response_format:"concise"},ctx));
   expect(c).toMatchObject({state:"ready",lines:{partial:true},summary:{modified:45},presentation:{available:45,returned:12,truncated:true}});
   expect(c.files).toHaveLength(12);
 });
 it("caps git history with the existing service contract, respecting smaller explicit limits",async()=>{
   const d=owned("git_log"); expect(JSON.parse(await d.execute({response_format:"concise"},ctx))).toHaveLength(8);
   expect(JSON.parse(await d.execute({response_format:"concise",maxCount:2},ctx))).toHaveLength(2);
   expect(JSON.parse(await d.execute({},ctx))).toHaveLength(20);
 });
 it("preserves opaque retained LSP records and separates presentation truncation from service metadata",async()=>{
   const d=owned("lsp"), args={operation:"workspaceSymbol",query:"local"};
   const out=JSON.parse(await d.execute({...args,response_format:"concise"},ctx));
   expect(out.items).toHaveLength(12); expect(out.items[8]).toEqual({name:"item8",opaque:8});
   expect(out).toMatchObject({message:"message",presentation:{available:40,returned:12,truncated:true}});
   expect(await d.execute({...args,response_format:"detailed"},ctx)).toBe(await d.execute(args,ctx));
 });
 it("does not advertise the read projection on mutations or tools owning an immutable artifact reread",()=>{
   for(const id of ["git_commit","ast_grep_replace","obsidian_edit","write_memory","fetch_url","install_mcp_server"])
     expect(owned(id).inputSchema.properties.response_format).toBeUndefined();
 });
});
