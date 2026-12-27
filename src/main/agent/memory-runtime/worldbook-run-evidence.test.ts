import {it,expect,vi,beforeAll,afterAll} from "vitest";
import {resolveRuntimeProfile} from "../../base/identity/runtime-profile";
import {initializeStorageContext} from "../../base/storage/storage-context";
import fs from "node:fs";import os from "node:os";import path from "node:path";
import {OpenAICompatAdapter} from "../../model/providers/openai-adapter";
import {dispatchPreparedModelCall,prepareModelCall} from "../../model/providers/prepared-model-call";
import {createMainAttachmentProjectionAuthority} from "../../memory/context/main-attachment-projection";
import {attachmentRunEvidence} from "../runtime/attachment-run-evidence";
import {worldbookRunEvidence} from "./worldbook-run-evidence";
const storageFixture=fs.mkdtempSync(path.join(os.tmpdir(),"p31-book-profile-"));
beforeAll(()=>{
 const testRoot=path.join(storageFixture,"test"),production=path.join(storageFixture,"unused");fs.mkdirSync(testRoot);fs.mkdirSync(production);
 const profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+testRoot],env:{},isPackaged:false,productionAppData:production}));
 for(const dir of [profile.dataRoot,profile.sessionRoot,profile.logsRoot])fs.mkdirSync(dir,{recursive:true});
});
afterAll(()=>fs.rmSync(storageFixture,{recursive:true,force:true}));
it("projects a real current book only into its session and retires an old file selection",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-book-"));try{
  const file=path.join(dir,"book.md");fs.writeFileSync(file,"## Moon\n- 常驻: yes\n\nordinary <paper> passage");
  const resolver=worldbookRunEvidence(()=>dir,"moon","",s=>s==="A");
  const target={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
  const [permit]=await resolver(target,new AbortController().signal);expect(permit.atSend()).toEqual({role:"user",content:expect.stringContaining("&lt;paper&gt;")});
  expect(await resolver({...target,sessionId:"other"},new AbortController().signal)).toEqual([]);
  fs.renameSync(file,path.join(dir,"archived"));expect(permit.atSend()).toBeNull();
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it("preserves authorized document and Worldbook text but masks identified credentials before real provider serialization",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-source-wire-")),owner=createMainAttachmentProjectionAuthority();
 const sourceFile=path.join(dir,"material.txt"),book=path.join(dir,"moon.md");
 const attachmentSecret="fixture-doc-value-not-a-real-credential",worldbookSecret="fixture-book-value-not-a-real-credential";
 try{
   fs.writeFileSync(sourceFile,"approved attachment prose <leaf>\napi_key: "+attachmentSecret);
   fs.writeFileSync(book,"## Moon\n- 常驻: yes\n\napproved Worldbook prose <paper>\npassword: "+worldbookSecret);
   const grant=owner.issue({sessionId:"A",userTurnId:"turn",userRevision:1,userText:"Review the sources",attachments:[{name:"document",filePath:sourceFile,kind:"document"}],assertCurrent(){}});
   const target={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
   const signal=new AbortController().signal;
   const document=await attachmentRunEvidence(grant,"chat",()=>"chat",async()=>fs.readFileSync(sourceFile,"utf8"))(target,signal);
   const worldbook=await worldbookRunEvidence(()=>dir,"moon","",id=>id==="A")(target,signal);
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
