import {it,expect,vi,beforeAll,afterAll} from "vitest";
import {resolveRuntimeProfile} from "../../base/identity/runtime-profile";
import {initializeStorageContext} from "../../base/storage/storage-context";
import fs from "node:fs";import os from "node:os";import path from "node:path";
import {OpenAICompatAdapter} from "../../model/providers/openai-adapter";
import {dispatchPreparedModelCall,prepareModelCall} from "../../model/providers/prepared-model-call";
import {createMainAttachmentProjectionAuthority} from "../../memory/context/main-attachment-projection";
import {attachmentRunEvidence} from "../runtime/attachment-run-evidence";
import {worldbookRunEvidence} from "./worldbook-run-evidence";
import {countLocalTokens} from "../../model/prompt/local-token-count";
import {WorldbookManager,type WorldbookEntry} from "../../knowledge/rag/worldbook";
const storageFixture=fs.mkdtempSync(path.join(os.tmpdir(),"p31-book-profile-"));
beforeAll(()=>{
 const testRoot=path.join(storageFixture,"test"),production=path.join(storageFixture,"unused");fs.mkdirSync(testRoot);fs.mkdirSync(production);
 const profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+testRoot],env:{},isPackaged:false,productionAppData:production}));
 for(const dir of [profile.dataRoot,profile.sessionRoot,profile.logsRoot])fs.mkdirSync(dir,{recursive:true});
});
afterAll(()=>fs.rmSync(storageFixture,{recursive:true,force:true}));
it("projects a real current book only into its session and retires an old file selection",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-book-"));try{
  const file=path.join(dir,"book.md");fs.writeFileSync(file,"## Moon\n- 常驻: yes\n- 触发词: moon\n\nordinary <paper> passage");
  const resolver=worldbookRunEvidence(()=>dir,"moon","chat",s=>s==="A");
  const target={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
  const [permit]=await resolver(target,new AbortController().signal);expect(permit.atSend()).toEqual({role:"user",content:expect.stringContaining("&lt;paper&gt;")});
  expect(await resolver({...target,sessionId:"other"},new AbortController().signal)).toEqual([]);
  fs.renameSync(file,path.join(dir,"archived"));expect(permit.atSend()).toBeNull();
  fs.renameSync(path.join(dir,"archived"),file);expect(permit.atSend()).toBeNull();
  let live=true;const cancel=new AbortController();
  const [fresh]=await worldbookRunEvidence(()=>dir,"moon","chat",id=>id==="A"&&live)(target,cancel.signal);
  expect(fresh.atSend()).not.toBeNull();live=false;expect(fresh.atSend()).toBeNull();live=true;expect(fresh.atSend()).toBeNull();
  const [again]=await resolver(target,cancel.signal);expect(again.atSend()).not.toBeNull();cancel.abort();expect(again.atSend()).toBeNull();
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it("preserves authorized document and Worldbook text but masks identified credentials before real provider serialization",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-source-wire-")),owner=createMainAttachmentProjectionAuthority();
 const sourceFile=path.join(dir,"material.txt"),book=path.join(dir,"moon.md");
 const attachmentSecret="fixture-doc-value-not-a-real-credential",worldbookSecret="fixture-book-value-not-a-real-credential";
 try{
   fs.writeFileSync(sourceFile,"approved attachment prose <leaf>\napi_key: "+attachmentSecret);
   fs.writeFileSync(book,"## Moon\n- 常驻: yes\n- 触发词: moon\n\napproved Worldbook prose <paper>\npassword: "+worldbookSecret);
   const grant=owner.issue({sessionId:"A",userTurnId:"turn",userRevision:1,userText:"Review the sources",attachments:[{name:"document",filePath:sourceFile,kind:"document"}],assertCurrent(){}});
   const target={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
   const signal=new AbortController().signal;
   const document=await attachmentRunEvidence(grant,"chat",()=>"chat",async()=>fs.readFileSync(sourceFile,"utf8"))(target,signal);
   const worldbook=await worldbookRunEvidence(()=>dir,"moon","chat",id=>id==="A")(target,signal);
   const config={provider:"Offline fixture",model:"fixture",baseUrl:"https://synthetic.invalid/v1",apiKey:"fixture-no-real-key",explicitTransport:"openai" as const};
   const adapter=new OpenAICompatAdapter("fixture",{id:"fixture",displayName:"Fixture",transport:"openai",baseUrl:config.baseUrl,authStyle:"bearer",defaultModel:"fixture",supportsTools:false,supportsThinking:false,cacheStrategy:"none",testStrategy:"text"});
   let outgoing="";
   vi.stubGlobal("fetch",vi.fn(async (request:Request)=>{
     outgoing=await request.text();
     return Response.json({choices:[{message:{role:"assistant",content:"ok"},finish_reason:"stop"}]});
   }));
   const prepared=prepareModelCall(adapter,{model:"fixture",stream:false,messages:[{role:"system",content:"text-free main rules"},{role:"user",content:"Review the sources"}]},config,
    {providerId:"fixture",transport:"openai",model:"fixture",framingVersion:"fixture"},{evidence:[...document,...worldbook]});
   const reply=await dispatchPreparedModelCall({prepared,config,timeoutMs:2_000});
   expect(reply.text).toBe("ok");
   expect(outgoing).toBe(prepared.serializedBody);
   expect(outgoing).toContain("approved attachment prose &lt;leaf&gt;");
   expect(outgoing).toContain("approved Worldbook prose &lt;paper&gt;");
   expect(outgoing).toContain("api_key: ***");
   expect(outgoing).toContain("password: ***");
   expect(outgoing).not.toContain(attachmentSecret);
   expect(outgoing).not.toContain(worldbookSecret);
   expect(JSON.parse(outgoing).messages.filter((message:{role:string})=>message.role==="system")).toEqual([{role:"system",content:"text-free main rules"}]);
 }finally{vi.unstubAllGlobals();await owner.close();fs.rmSync(dir,{recursive:true,force:true})}
});

const audience={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
it("selects only current-user keywords, deterministic direct entries before one linked level, and deduplicates IDs",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"h3-book-select-"));
 try{
  fs.writeFileSync(path.join(dir,"z.md"),"## Linked\n- 触发词: orbit\n- 连带触发: deep\n\nH3_LINKED\n## Deep\n- 触发词: deep\n\nH3_DEEP\n## Permanent\n- 常驻: yes\n- 触发词: unrelated\n\nH3_NOT_MATCHED");
  fs.writeFileSync(path.join(dir,"a.md"),"## Direct\n- 触发词: nebula\n- 连带触发: orbit\n\nH3_DIRECT\n## Direct\n- 触发词: nebula\n\nH3_DUPLICATE\n## Permanent Match\n- 常驻: yes\n- 触发词: nebula\n\nH3_PERMANENT_MATCH");
  const [permit]=await worldbookRunEvidence(()=>dir,"nebula","chat",id=>id==="A")(audience,new AbortController().signal);
  const body=permit.atSend()!.content;
  for(const token of ["H3_DIRECT","H3_PERMANENT_MATCH","H3_LINKED"])expect(body).toContain(token);
  for(const token of ["H3_DUPLICATE","H3_DEEP","H3_NOT_MATCHED"])expect(body).not.toContain(token);
  expect(body.indexOf("H3_PERMANENT_MATCH")).toBeLessThan(body.indexOf("H3_LINKED"));
  expect(await worldbookRunEvidence(()=>dir,"no match","chat",()=>true)(audience,new AbortController().signal)).toEqual([]);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
it.each([["chat",1500],["work",800]] as const)("uses complete escaped and masked entries within %s local-token budget, at most eight",async(mode,limit)=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"h3-book-budget-"));
 try{
  const large="&<>'😀".repeat(1800);
  const entries=["## Huge\n- 触发词: quartz\n\nH3_TOO_LARGE"+large+"H3_LARGE_END",
   "## Invalid\n- 触发词: quartz\n\nH3_XML_INVALID"+String.fromCharCode(1),
   ...Array.from({length:10},(_,i)=>"## Note-"+i+"\n- 触发词: quartz\n\nH3_BEGIN_"+i+" &<😀 password: secret-fixture-"+i+"\nH3_END_"+i)];
  fs.writeFileSync(path.join(dir,"book.md"),entries.join("\n"));
  const [permit]=await worldbookRunEvidence(()=>dir,mode==="work"?"@世界书 quartz":"quartz",mode,()=>true)(audience,new AbortController().signal);
  const body=permit.atSend()!.content;
  expect(countLocalTokens(body)).toBeLessThanOrEqual(limit);
  expect(body).toContain("H3_BEGIN_0");expect(body).toContain("H3_END_0");
  expect(body).toContain("&amp;&lt;😀");expect(body).not.toContain("secret-fixture-0");
  expect(body).not.toContain("H3_TOO_LARGE");expect(body).not.toContain("H3_LARGE_END");expect(body).not.toContain("H3_XML_INVALID");
  const starts=[...body.matchAll(/H3_BEGIN_(\d+)/g)].map(m=>m[1]); const ends=[...body.matchAll(/H3_END_(\d+)/g)].map(m=>m[1]);
  expect(starts).toEqual(ends);expect(starts.length).toBeLessThanOrEqual(8);
  expect(body).toContain("部分匹配条目");
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it("unknown or Code direct callers cannot select any worldbook evidence or even resolve the catalog",async()=>{
 const resolve=vi.fn(()=>{throw Error("not an admitted mode")});
 for(const mode of ["","code","learn",undefined]){
   expect(await worldbookRunEvidence(resolve,"quartz",mode as never,()=>true)(audience,new AbortController().signal)).toEqual([]);
 }
 expect(resolve).not.toHaveBeenCalled();
});
it("new current-user selection is deterministic regardless of legacy catalog order without reordering the catalog",()=>{
 const entry=(id:string):WorldbookEntry=>({id,enabled:true,keywords:["quartz"],content:id,priority:5,permanent:false,intrinsicValue:1,linkTriggers:[]});
 const book=new WorldbookManager("fixture-only",{debug:false});
 book.loadFromEntries([entry("wb_z_last"),entry("wb_a_first")]);
 expect(book.getEntries().map(e=>e.id)).toEqual(["wb_z_last","wb_a_first"]);
 expect(book.selectCurrentUserEntries("quartz").entries.map(e=>e.id)).toEqual(["wb_a_first","wb_z_last"]);
 expect(book.getEntries().map(e=>e.id)).toEqual(["wb_z_last","wb_a_first"]);
});
