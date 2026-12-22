/** Offline acceptance against this built application, its real UI/IPC/runner/SQLite, and synthetic model output. */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { _electron: electron } = require("playwright");

const repo = path.resolve(__dirname, "../..");
const output=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-code-status-electron-"));
const isolation = path.join(output, "isolated"), profile = path.join(isolation, "profile", "Firefly-test");
for (const dir of [profile, "project-a", "synthetic-user", "appdata", "localappdata", "temp", "cache"].map(dir => path.isAbsolute(dir) ? dir : path.join(isolation, dir))) fs.mkdirSync(dir, { recursive: true });
const fixtureRoot = path.join(isolation, "project-a"), fixtureFile = path.join(fixtureRoot, "proof.ts");
fs.writeFileSync(fixtureFile, 'export const count: number = "wrong";\n');
fs.writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ name: "p3-2-local-fixture", private: true }));
fs.writeFileSync(path.join(fixtureRoot, "tsconfig.json"), JSON.stringify({ compilerOptions: { skipLibCheck: true, noEmit: true }, include: ["proof.ts"] }));
fs.cpSync(path.dirname(require.resolve("typescript/package.json")), path.join(fixtureRoot, "node_modules", "typescript"), { recursive: true });
const config = { provider: "OpenRouter", baseUrl: "https://memory-qa.invalid/v1", model: "openai/gpt-6.1-sol", apiKey: "synthetic-only-not-a-real-key", explicitTransport: "openai", contextWindowTokens: 128000 };
fs.writeFileSync(path.join(profile, "model-settings.json"), JSON.stringify({ schemaVersion: 2, contextWindowVersion: 2, mode: "manual", ...config, perProvider: { OpenRouter: config }, modelProfiles: [{ id: "offline-phase3", ...config }], defaultModelProfileId: "offline-phase3", chatRequestTimeoutSec: 30, rerankerMode: "none" }));
fs.writeFileSync(path.join(profile, "app-settings.json"), JSON.stringify({ locale: "zh-CN", autoCheckUpdates: false }));
const wrapper = path.join(output, "qa-main.cjs");
fs.writeFileSync(wrapper, `
const fs=require('node:fs'),path=require('node:path');
const {app,session,dialog,shell,BrowserWindow}=require('electron');
const repo=${JSON.stringify(repo)},output=${JSON.stringify(output)},isolation=${JSON.stringify(isolation)},fixtureRoot=${JSON.stringify(fixtureRoot)},fixtureFile=${JSON.stringify(fixtureFile)};
app.setAppPath(repo);app.setPath('home',path.join(isolation,'synthetic-user'));app.setPath('appData',path.join(isolation,'appdata'));
// These are only the newly launched synthetic process's windows.
app.on('browser-window-created',(_event,win)=>{
 win.webContents.setBackgroundThrottling(false);
 win.setFocusable(false);for(const m of ['show','showInactive','focus','moveTop'])win[m]=()=>{};
});
const qa=global.__codeStatusQa={requests:[],acks:[],blocked:[],dialogs:[],suppressed:[]};
const ipc=require('electron').ipcMain,handle=ipc.handle.bind(ipc);ipc.handle=(channel,handler)=>handle(channel,(event,...args)=>{const answer=handler(event,...args);if(channel==='agui:run')Promise.resolve(answer).then(x=>qa.acks.push(x),()=>{});return answer});
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(isolation,'project-a')]});dialog.showErrorBox=(title,content)=>qa.dialogs.push({title,content});shell.openExternal=async()=>{throw Error('QA_EXTERNAL_BLOCKED')};

globalThis.fetch=async(input,init)=>{
  const req=new Request(input,init),url=new URL(req.url);
  if(url.hostname!=='memory-qa.invalid'){qa.blocked.push('fetch');throw Error('OFFLINE_ONLY');}
  const body=JSON.parse(await req.text()),msgs=body.messages||[];
  const prompt=m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('P34_FIXTURE_');
  const i=msgs.findLastIndex(prompt),text=i>=0?msgs[i].content:'',stage=msgs.slice(i+1).filter(m=>m.role==='tool').length;
  const put={path:fixtureFile,content:'export const count: number = 5;\\n'},check={cwd:fixtureRoot,verificationType:'typecheck'};
  const recipes=text.includes('P34_FIXTURE_REPAIR')?[['write_file',put],['run_verification',check]]:text.includes('P34_FIXTURE_STALE')?[['run_verification',check],['write_file',{...put,content:'export const count: number = 7;\\n'}]]:text.includes('P34_FIXTURE_FAIL')||text.includes('P34_FIXTURE_ABA')?[['run_verification',check]]:[];
  qa.requests.push({round:stage,leaks:JSON.stringify(body).includes('"codeCommand":')||JSON.stringify(body).includes('"observedCodeTurn":')||JSON.stringify(body).includes('"observedCode":')});
  if(text.includes('P34_FIXTURE_ABA')&&stage===1){qa.paused=true;await new Promise(r=>qa.release=r);}
  const recipe=recipes[stage],id='p34-'+qa.requests.length;
  if(recipe && !body.tools?.some(t=>t.function?.name===recipe[0]))throw Error('MISSING_REAL_TOOL:'+recipe[0]);
  const message=recipe?{role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name:recipe[0],arguments:JSON.stringify(recipe[1])}}]}:{role:'assistant',content:'Offline status fixture response.'};
  const finish=recipe?'tool_calls':'stop',usage={prompt_tokens:33,completion_tokens:4,total_tokens:37};
  if(!body.stream)return Response.json({choices:[{index:0,message,finish_reason:finish}],usage});
  const chunk=(delta,reason)=>JSON.stringify({id,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason:reason}],...(reason?{usage}:{})});
  return new Response('data: '+chunk(message,null)+'\\n\\ndata: '+chunk({},finish)+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
};
for(const name of ['node:http','node:https']){const mod=require(name);for(const method of ['request','get'])mod[method]=()=>{qa.blocked.push({layer:name,method});throw Error('QA_HTTP_BLOCKED')}}
function blockSession(s){s.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(details,done)=>{qa.blocked.push({layer:'chromium',origin:new URL(details.url).origin});done({cancel:true})});}
app.on('session-created',blockSession);app.whenReady().then(()=>blockSession(session.defaultSession));
for(const method of ['request','fetch'])require('electron').net[method]=()=>{qa.blocked.push({layer:'electron-net',method});throw Error('QA_NET_BLOCKED')};
const main=path.join(repo,'dist','main','main');require(path.join(main,'app','identity-preflight.js'));
const bg=require(path.join(main,'app','background.js')),realStart=bg.startBackground;
bg.startBackground=deps=>{const guarded={...deps,channels:{...deps.channels,start:async()=>{},stop:async()=>{}},scheduler:{...deps.scheduler,start:()=>{},stop:async()=>{}}};for(const key of ['pruneRemovedMcp','syncBuiltInMcp','restoreMcp','scheduleEmbeddingRefresh','initializeReranker','prewarmScreenshot','scheduleUpdateCheck','startProactiveTrigger'])guarded[key]=async()=>{qa.suppressed.push(key)};const handle=realStart(guarded);handle.settled.then(()=>{qa.ready=true});return handle};
require(path.join(main,'index.js'));
qa.showChat=id=>require(path.join(main,'platform','windows','create-aux-windows.js')).showReactChatWindow(id);
qa.target=()=>require(path.join(main,'platform','interaction','active-chat-target.js')).activeChatTargetRegistry.getActive();
`);

const env = {};
for (const name of ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "NUMBER_OF_PROCESSORS"]) if (process.env[name]) env[name] = process.env[name];
Object.assign(env, { USERPROFILE: path.join(isolation, "synthetic-user"), APPDATA: path.join(isolation, "appdata"), LOCALAPPDATA: path.join(isolation, "localappdata"), TEMP: path.join(isolation, "temp"), TMP: path.join(isolation, "temp"), TMPDIR: path.join(isolation, "temp"), XDG_CACHE_HOME: path.join(isolation, "cache"), CI: "1" });
const git=spec=>cp.execFileSync("git",["rev-parse",spec],{cwd:repo,encoding:"utf8"}).trim();
assert.equal(cp.spawnSync("git",["diff","--quiet","HEAD","--"],{cwd:repo}).status,0,"The tested sources must match a local commit.");
const evidence = { head: git("HEAD"), tree: git("HEAD^{tree}"), output, checks: [], launches: [], screenshots: [], failures: [] };
let application, chat;
const record = (name, detail = {}) => { evidence.checks.push({ name, ...detail }); console.log("CHECK", name); };
const eventually = async (read, check, label) => {
  for (let i = 0; i < 160; i++) { const value = await read(); if (check(value)) return value; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw Error(`QA_TIMEOUT: ${label}`);
};
async function open() {
  application = await electron.launch({ executablePath: require("electron"), args: [wrapper, "--firefly-profile=test", `--firefly-isolation-root=${path.join(isolation, "profile")}`], cwd: repo, env, timeout: 30000 });
  application.process().stdout?.on("data", data => fs.appendFileSync(path.join(output, "process.log"), data));
  application.process().stderr?.on("data", data => fs.appendFileSync(path.join(output, "process.log"), data));
  await eventually(() => application.evaluate(() => !!global.__codeStatusQa.ready), Boolean, "application ready");
  await application.evaluate(() => global.__codeStatusQa.showChat());
  chat = await eventually(async () => application.windows().find(page => page.url().includes("/react/")), Boolean, "chat window");
  chat.setDefaultTimeout(15000);
  await chat.waitForFunction(() => !!window.chatStore && !!window.agui);
  {
    const shown = await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().map(w => w.isVisible() || w.isFocused()));
    assert.ok(shown.length > 0 && !shown.some(Boolean), "synthetic GUI remains hidden and unfocused");
    record("only-private-hidden-and-unfocused-windows");
  }
  const identity = await application.evaluate(({ app }) => ({ pid: process.pid, version: process.versions.electron, userData: app.getPath("userData"), sessionData: app.getPath("sessionData"), home: app.getPath("home"), appPath: app.getAppPath() }));
  for (const key of ["userData", "sessionData", "home"]) assert.ok(identity[key].startsWith(isolation + path.sep), key);
  assert.equal(identity.appPath, repo); record("real-electron-private-profile", identity);
  await chat.evaluate(() => { window.__phase3Events = []; window.agui.onEvent(event => window.__phase3Events.push(event)); });
}
async function close() {
  if (!application) return;
  const qa = await application.evaluate(() => ({ blocked: global.__codeStatusQa.blocked, dialogs: global.__codeStatusQa.dialogs, suppressed: global.__codeStatusQa.suppressed, requests: global.__codeStatusQa.requests }));
  assert.deepEqual(qa.dialogs, []); evidence.launches.push(qa);
  const owned = application;
  const exit = new Promise(resolve => owned.process().once("exit", (code, signal) => resolve({ code, signal })));
  await owned.evaluate(({ app }) => { setImmediate(() => app.quit()); });
  let timer; const status = await Promise.race([exit, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("QA_OWN_PROCESS_DID_NOT_EXIT")), 15000); })]).finally(() => clearTimeout(timer));
  assert.equal(status.code, 0); application = undefined; record("owned-process-and-worker-closed", status);
}

async function send(label,whileRunning) {
  await chat.evaluate(()=>{window.__phase3Events=[]});
  const input=chat.locator("textarea").first();await input.fill(label);await input.press("Enter");
  if(whileRunning)await whileRunning();
  const end=await eventually(()=>chat.evaluate(()=>window.__phase3Events.find(e=>e.type==="RUN_FINISHED"||e.type==="RUN_ERROR")),Boolean,label);
  record("finished:"+label,{kind:end.type,runStatus:end.result?.status,facts:end.observedCode?.observation});
  assert.equal(end.type,"RUN_FINISHED");assert.equal(end.result.status,"success");
  return end.observedCode?.observation;
}
async function tier(name){
  const button=chat.locator(".ff-permission-control:visible").first();
  if((await button.getAttribute("class")).split(" ").includes("is-"+name))return;
  await button.click();await chat.locator(".ff-permission-panel__option.is-"+name+":visible").click();
  await chat.locator(".ff-permission-control.is-"+name+":visible").first().waitFor();
}
(async()=>{
 console.log("OUTPUT",output);
 try{
  await open();
  const code=chat.locator('.ff-mode-switch [data-mode="code"]:visible').first();
  await code.click();await eventually(()=>code.getAttribute("aria-checked"),v=>v==="true","select Code mode");
  await chat.locator(".ff-composer__workspace:visible").first().click();
  await eventually(()=>chat.locator(".ff-composer__workspace:visible").first().innerText(),label=>label.includes("project-a"),"actual selected fixture project");
  await send("P34_FIXTURE_SEED"); // create the active Code conversation from its welcome view
  await tier("full");
  const pure=await send("P34_FIXTURE_READ");assert.deepEqual(pure,{work:"analysis",verification:{}});
  const fail=await send("P34_FIXTURE_FAIL");assert.equal(fail?.verification?.typecheck,"failed");
  const good=await send("P34_FIXTURE_REPAIR");assert.equal(good?.verification?.typecheck,"exited_zero");assert.equal(good?.work,"changed");
  await chat.locator(".ff-run-activity__title").filter({hasText:"å½“è½®å‘½ä»¤é€€å‡º 0"}).last().waitFor();
  const stale=await send("P34_FIXTURE_STALE");assert.equal(stale?.work,"changed");assert.equal(stale?.verification?.typecheck,"stale_or_unconfirmed");
  const revoked=await send("P34_FIXTURE_ABA",async()=>{
   await eventually(()=>application.evaluate(()=>!!global.__codeStatusQa.paused),Boolean,"after command before final answer");
   try{await tier("read-only");await tier("full");}finally{await application.evaluate(()=>global.__codeStatusQa.release?.());}
  });
  assert.deepEqual(revoked,{work:"unknown",verification:"unavailable"});
  await chat.reload();await chat.waitForFunction(()=>!!window.chatStore);
  assert.equal(await chat.locator(".ff-run-activity__title").filter({hasText:"å½“è½®å‘½ä»¤é€€å‡º 0"}).count(),0);
  record("restored-history-does-not-claim-current-command");
  const reqs=await application.evaluate(()=>global.__codeStatusQa.requests);
  const acks=await application.evaluate(()=>global.__codeStatusQa.acks);
  assert.ok(acks.filter(a=>a?.mainOwnsTerminal===true && a.observedCodeTurn===true).length>=5);
  assert.ok(reqs.length>0 && reqs.every(r=>!r.leaks));
  record("no-internal-status-fields-in-actual-serialized-model-requests",{count:reqs.length});
 }catch(e){evidence.failures.push(String(e?.stack??e));process.exitCode=1}
 finally{try{await close()}catch(e){evidence.failures.push(String(e));process.exitCode=1}
 fs.writeFileSync(path.join(output,"report.json"),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));}
})();
