/** Offline fixture and raw retrieval measurement. This measures the registered tool, not cloud LLM quality.
 * Run one process per cold trial. FIREFLY_P31_REPORT selects an evidence file outside the checkout. */
import { test, expect,vi } from "vitest";
import { dispatchToolCall } from "../loop/tool-dispatcher";
import { ExecutionLedger } from "../loop/execution-ledger";
import net from "node:net";
import {fixtureWorkspace} from "../../features/sessions/retrieval-fixture-grants.test-support";
import {createRunLocalRetrieval} from "../runtime/run-local-retrieval";
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { registerSearchTextTool } from "./search-code-tools";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import type { ToolContext } from "../../tooling/registry/tool-context";
interface Gold { query: string; file:string; line:number; kind:"code"|"markdown"|"office"|"obsidian" }
const gold:Gold[] = [];
for(let n=1;n<=3;n++){
 for(const [kind,dir,ext] of [["code","src","ts"],["markdown","docs","md"],["obsidian","notes","md"]] as const)
  gold.push({query:`Verified-${kind}-D${n}`,file:`${dir}/case${n}.${ext}`,line:3,kind});
 gold.push({query:`Verified-office-D${n}`,file:`materials/case${n}.${n===3?"pdf":"docx"}`,line:n===3?2:3,kind:"office"});
}
const norm=(t:string)=>t.replaceAll("\\","/");
function docx(text:string):Promise<Buffer>{const z=new(require("jszip"))();z.file("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+["Heading","Source",text].map(v=>"<w:p><w:r><w:t>"+v+"</w:t></w:r></w:p>").join("")+"</w:body></w:document>");return z.generateAsync({type:"nodebuffer"});}
function pdf(text:string):Promise<Buffer>{return new Promise((resolve,reject)=>{const d=new(require("pdfkit"))(),xs:Buffer[]=[];d.on("data",(x:Buffer)=>xs.push(x));d.on("error",reject);d.on("end",()=>resolve(Buffer.concat(xs)));d.text(text);d.end();});}
test("pre-registered code/Markdown/Office-PDF/vault source and line, no pretrained model fixture",async()=>{
 const base=await fs.mkdtemp(path.join(os.tmpdir(),"firefly-p3-1-bench-"));
 try {
  for(const d of ["src","docs","notes","materials",".obsidian","reference"])await fs.mkdir(path.join(base,d));
  // Ballast has similar words but never the exact locator. No real workspace/home files are touched.
  for(let n=0;n<96;n++)await fs.writeFile(path.join(base,"reference","source"+n+".txt"),Array.from({length:48},(_,i)=>"Reference guide for verified items and sections "+n+"-"+i).join("\n"));
  for(const g of gold){const body=g.file.endsWith(".docx")?await docx(g.query):g.file.endsWith(".pdf")?await pdf(g.query):"Heading\nSource\n"+g.query+"\nEnd";await fs.writeFile(path.join(base,g.file),body);}
  const flags={native:0,"async-node":0,cache:0};const group=process.env.FIREFLY_P31_GROUP??"no-model",mode=group==="no-lsp"?"code":"work";
  const fetches=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("offline fixture")});const netCalls=vi.spyOn(net.Socket.prototype,"connect").mockImplementation(function(){throw Error("offline fixture")});
  registerSearchTextTool({native:group==="no-native"?"off":"auto",application:{isPackaged:false,getAppPath:()=>process.cwd(),resources:path.join(base,"absentResources")},onBackend:v=>{flags[v]++},onHitCache:()=>{flags.cache++}});const tool=toolRegistry.getById("search_text")!;expect(tool).toBeDefined();
  const samples:{id:string;kind:string;phase:string;ms:number;hit:boolean}[]=[];
  const binding={workspaceRoot:base,boundAt:1};const ctx:ToolContext={userQuery:"Find the cited source",resolvedWorkspaceRoot:base,mode,localRetrieval:createRunLocalRetrieval({mode,session:"offline-bench",currentMode:()=>mode,workspaceAuthority:fixtureWorkspace("offline-bench",mode,binding.workspaceRoot),available:()=>true})};
  const throughDispatcher=process.env.FIREFLY_P31_DISPATCH==="1";
  const dispatchContext={tools:[tool],state:{uncertainEffects:[],todoItems:[]},toolContext:ctx,executionLedger:new ExecutionLedger()};
  for(let round=0;round<3;round++){for(const g of gold){
    const t=performance.now(),args={query:g.query,maxMatches:5,response_format:"concise"};
    const body=throughDispatcher
      ? (await dispatchToolCall({id:g.query+":"+round,name:"search_text",arguments:JSON.stringify(args)},dispatchContext)).output
      : await tool.execute(args,ctx);
    const result=body?JSON.parse(body):{};
    const hit=Array.isArray(result.matches)&&result.matches.some((m:{path:string;line:number})=>norm(m.path)===g.file&&m.line===g.line);
    samples.push({id:g.query,kind:g.kind,phase:round===0?"first-pass":"warm",ms:performance.now()-t,hit});
  }}
  const network={fetch:fetches.mock.calls.length,connect:netCalls.mock.calls.length};fetches.mockRestore();netCalls.mockRestore();
  expect(network).toEqual({fetch:0,connect:0});expect(samples).toHaveLength(36);expect(samples.every(s=>s.hit)).toBe(true);expect(flags[group==="no-native"?"async-node":"native"]).toBeGreaterThan(0);
  if(throughDispatcher)expect(flags.cache).toBe(24);
  if(process.env.FIREFLY_P31_REPORT)await fs.writeFile(process.env.FIREFLY_P31_REPORT,JSON.stringify({scope:(throughDispatcher?"governed dispatcher":"registered search tool")+"; cold process first corpus pass, not a flushed OS page cache; misses kept",gold,samples,flags,group,network},null,2));
 } finally {if(path.dirname(path.resolve(base))!==path.resolve(os.tmpdir())||!path.basename(base).startsWith("firefly-p3-1-bench-"))throw Error("invalid fixture root");await fs.rm(base,{recursive:true,force:true});}
});
