// Explicit opt-in on Windows after pnpm run build and pnpm run build:text-search-helper; uses only an isolated synthetic profile.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const repo=path.resolve(__dirname,"../..");
const resolve=x=>require.resolve(x,{paths:[repo]});
const { _electron:electron }=require(resolve("playwright"));
const executable=require(resolve("electron"));
const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"firefly-p31-real-app-"));
const profile=path.join(root,"isolation");
const allowed=path.join(root,"workspace"),next=path.join(root,"workspace-next");
for(const folder of [profile,allowed,next])fs.mkdirSync(folder);
fs.writeFileSync(path.join(allowed,"manual.md"),"Title\nWindows compiled offline source\n");
fs.mkdirSync(path.join(allowed,".obsidian"));
fs.mkdirSync(path.join(allowed,"notes"));
fs.writeFileSync(path.join(allowed,"notes","observatory.md"),"# Reference\nRhoObsidian-A-417\n");
fs.writeFileSync(path.join(next,"different.md"),"Windows compiled offline source\n");
(async()=>{
 const env={...process.env,FIREFLY_RUNTIME_PROFILE:"smoke",FIREFLY_ISOLATION_ROOT:profile};
 delete env.ELECTRON_RUN_AS_NODE;delete env.VITE_DEV;
 const app=await electron.launch({executablePath:executable,args:[repo,"--firefly-profile=smoke","--firefly-isolation-root="+profile,"--disable-background-networking"],cwd:repo,env,timeout:35_000});
 const evidence={pid:app.process().pid,cases:[],errors:[]};
 try{
  let page;
  for(let attempt=0;attempt<100;attempt++){
   page=app.windows().find(page=>/react\/index/.test(page.url()));
   if(page)break;
   if(attempt===5){
    await app.evaluate(({BrowserWindow})=>{
     const visible=BrowserWindow.getAllWindows().filter(win=>!win.isDestroyed()).find(win=>/react\/index/.test(win.webContents.getURL()));
     visible?.show();
    });
   }
   await new Promise(r=>setTimeout(r,250));
  }
  if(!page){
   const windows=app.windows().map(page=>page.url().split("?")[0]);
   throw Error("Development Chat UI unavailable: "+JSON.stringify(windows));
  }
  await page.waitForFunction(()=>!!window.chatStore);
  page.on("pageerror",e=>evidence.errors.push(e.message));
  const sessions=await page.evaluate(async root=>{
   const ids={};for(const mode of ["work","code"]){
    const s=await window.chatStore.create({identityId:null,mode,title:"Offline P3-1 smoke "+mode});
    if(!(await window.chatStore.setWorkspace(s.id,root)).ok)throw Error("Could not bind isolated workspace");
    ids[mode]=s.id;
   }
   return ids;
  },allowed);
  const test=async(mode,epoch,toolName="search_text")=>app.evaluate(async({app},{repo,id,mode,epoch,toolName})=>{
   const require=process.mainModule.require.bind(process.mainModule), base=repo+"\\dist\\main\\main\\";
   const sessionsStore=require(base+"features\\sessions\\chats-store.js");
   const {getWorkspaceBinding,getSessionKind}=sessionsStore;
   const {toolRegistry}=require(base+"tooling\\registry\\tool-registry.js");
   const {createRunLocalRetrieval,workspaceBindingEpochReader}=require(base+"agent\\runtime\\run-local-retrieval.js");
   const {dispatchToolCall}=require(base+"agent\\loop\\tool-dispatcher.js");
   const {ExecutionLedger}=require(base+"agent\\loop\\execution-ledger.js");
   const tool=toolRegistry.getById(toolName);if(!tool||!tool.enabled)throw Error("Registered tool unavailable");
   const save=globalThis.__fireflyP31Smoke??=new Map();
   const scopeKey=id+":"+toolName;
   let data=save.get(scopeKey);
   if(!data){
    const binding=getWorkspaceBinding(id);if(!binding)throw Error("No persisted workspace binding");
    const epoch=workspaceBindingEpochReader(sessionsStore),stamp=epoch(id);
    const access=createRunLocalRetrieval({mode,session:id,workspace:binding,liveWorkspace:()=>getWorkspaceBinding(id),workspaceCurrent:()=>epoch(id)===stamp,
     currentMode:()=>getSessionKind(id)?.mode,available:key=>toolRegistry.getById(key)?.enabled===true,documents:()=>[]});
    data={ctx:{state:{uncertainEffects:[],todoItems:[]},tools:[tool],executionLedger:new ExecutionLedger(),
      toolContext:{mode,runId:"isolated-smoke-"+mode,conversationId:id,resolvedWorkspaceRoot:binding.workspaceRoot,
       userQuery:"Find a source",localRetrieval:access}},call:{id:"find-"+toolName,name:toolName,
       arguments:JSON.stringify(toolName==="obsidian_search"?{query:"RhoObsidian-A-417",relativeDir:"notes"}:
        toolName==="obsidian_read_section"?{path:"notes/observatory.md",headingPath:["Reference"]}:
        {query:"Windows compiled offline source",response_format:"concise",maxMatches:5})}};
    save.set(scopeKey,data);
   }
   const fetch=globalThis.fetch,connect=require("node:net").Socket.prototype.connect;
   let network=0;
   globalThis.fetch=async()=>{network++;throw Error("Smoke model network denied");};
   require("node:net").Socket.prototype.connect=function(){network++;throw Error("Smoke network denied");};
   try{
    const result=await dispatchToolCall(data.call,data.ctx);
    const output=result.output;
    const hit=output&&(toolName==="search_text"?JSON.parse(output).matches?.find(v=>v.path==="manual.md"&&v.line===2)
      : toolName==="obsidian_search"?output.replaceAll("\\","/").split("\n").includes("- notes/observatory.md [正文匹配]")
        : output.includes("RhoObsidian-A-417"));
    return {mode,epoch,toolName,outcome:result.outcome,category:result.category,hit:!!hit,network,
      genuineApp:!app.isPackaged&&app.getName()==="Firefly-smoke",platform:process.platform};
   }finally{globalThis.fetch=fetch;require("node:net").Socket.prototype.connect=connect;}
  },{repo,id:sessions[mode],mode,epoch,toolName});
  for(const mode of ["work","code"]){
   await page.evaluate(id=>window.chatStore.openInReactChatWindow(id),sessions[mode]);
   const tools=mode==="work"?["search_text","obsidian_search","obsidian_read_section"]:["search_text"];
   for(const id of tools){
    const first=await test(mode,"original",id);evidence.cases.push(first);
    assert.equal(first.genuineApp,true);assert.equal(first.platform,"win32");assert.equal(first.network,0);assert.equal(first.outcome,"success");assert.equal(first.hit,true);
   }
   await page.evaluate(async ({id,root})=>{if(!(await window.chatStore.setWorkspace(id,root)).ok)throw Error("Could not rebind");},{id:sessions[mode],root:next});
   for(const id of tools){
    const revoked=await test(mode,"rebound",id);evidence.cases.push(revoked);
    assert.equal(revoked.network,0);assert.equal(revoked.category,"permission_denied");assert.equal(revoked.hit,false);
   }
  }
  evidence.ok=true;
 }catch(error){evidence.ok=false;evidence.failure=String(error?.message??error);throw error;}
 finally{fs.writeFileSync(path.join(root,"p31-real-evidence.json"),JSON.stringify(evidence,null,2));console.log(JSON.stringify({evidence:root,...evidence}));await app.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
