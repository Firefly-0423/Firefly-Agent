/** Offline acceptance against the built application, real preload/IPC, Worker and SQLite. */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { _electron: electron } = require("playwright");

const repo = path.resolve(__dirname, "../..");
const permissionsOnly = process.argv.includes("--project-permissions-only");
const output = path.join(permissionsOnly ? os.tmpdir() : path.join(repo, ".verification"),
  `electron-p3-${permissionsOnly ? "project-permissions" : "2-dreaming"}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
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
const seeds = [["I always prefer English for our chats", "language", "English"]];
const wrapper = path.join(output, "qa-main.cjs"), requestLog = path.join(output, "model-requests.ndjson");
fs.writeFileSync(wrapper, `
const fs=require('node:fs'),path=require('node:path');
const {app,session,dialog,shell,BrowserWindow}=require('electron');
const repo=${JSON.stringify(repo)},output=${JSON.stringify(output)},isolation=${JSON.stringify(isolation)},fixtureRoot=${JSON.stringify(fixtureRoot)},fixtureFile=${JSON.stringify(fixtureFile)};
app.setAppPath(repo);app.setPath('home',path.join(isolation,'synthetic-user'));app.setPath('appData',path.join(isolation,'appdata'));
// These are only the newly launched synthetic process's windows.
app.on('browser-window-created',(_event,win)=>{
 win.webContents.setBackgroundThrottling(false);
 if(${permissionsOnly}){win.setFocusable(false);for(const m of ['show','showInactive','focus','moveTop'])win[m]=()=>{};}
});
const qa=global.__memoryQa={requests:[],actions:[],blocked:[],dialogs:[],suppressed:[]};
const ipc=require('electron').ipcMain,handle=ipc.handle.bind(ipc);ipc.handle=(channel,handler)=>handle(channel,(event,...args)=>{if(channel==='memory-panel:apply-action')qa.actions.push(args[0]);return handler(event,...args)});
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(isolation,'project-a')]});dialog.showErrorBox=(title,content)=>qa.dialogs.push({title,content});shell.openExternal=async()=>{throw Error('QA_EXTERNAL_BLOCKED')};
const seeds=${JSON.stringify(seeds)};
globalThis.fetch=async(input,init)=>{
 const request=new Request(input,init),url=new URL(request.url);
 if(url.hostname!=='memory-qa.invalid'){qa.blocked.push({layer:'fetch',origin:url.origin});throw Error('QA_NETWORK_BLOCKED')}
 const body=JSON.parse(await request.text()),natural=JSON.stringify(body.messages||[]).includes('Protocol: user-fact-v2');
 const item={kind:natural?'natural':'chat',body};qa.requests.push(item);fs.appendFileSync(${JSON.stringify(requestLog)},JSON.stringify(item)+'\\n');
 const seed=natural&&seeds.find(s=>(body.messages||[]).some(m=>m.role==='user'&&String(m.content).includes(s[0])));
 const facts=seed?[{subject:'user',attribute:seed[1],value:seed[2],polarity:'positive',status:'asserted',quote:seed[0],reason:'Synthetic direct durable user statement'}]:[];
 const usage={prompt_tokens:100,completion_tokens:20,total_tokens:120};
 const verify=messages=>messages.findLastIndex(m=>m.role==='user'&&String(m.content).includes('P3-2 offline verification fixture'));
 const current=verify(body.messages||[]);
 if(!natural&&current>=0){
  const done=(body.messages||[]).slice(current+1).filter(m=>m.role==='tool'),stage=done.length;
  if(stage<3){
   const name=stage===1?'write_file':'run_verification';
   if(!body.tools?.some(t=>t.function?.name===name))throw Error('QA_BUILTIN_TOOL_MISSING:'+name);
   const args=stage===1?{path:fixtureFile,content:'export const count: number = 1;\\n'}:{cwd:fixtureRoot,verificationType:'typecheck'};
   const toolCall={index:0,id:'p32-work-verify-'+stage,type:'function',function:{name,arguments:JSON.stringify(args)}};
   if(body.stream===true){
    const chunk=(delta,finish_reason)=>JSON.stringify({id:'p32-verify',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage}:{})});
    return new Response('data: '+chunk({role:'assistant',tool_calls:[toolCall]},null)+'\\n\\ndata: '+chunk({},'tool_calls')+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
   }
   return Response.json({choices:[{index:0,message:{role:'assistant',content:'',tool_calls:[toolCall]},finish_reason:'tool_calls'}],usage});
  }
  qa.verification=done.slice(0,3).map(tool=>{try{const receipt=JSON.parse(tool.content),data=typeof receipt.message==='string'?JSON.parse(receipt.message):receipt;return {passed:data.passed,exitCode:data.exitCode,success:data.success}}catch{return null}});
 }
 if(natural||body.stream!==true)return Response.json({choices:[{index:0,message:{role:'assistant',content:natural?JSON.stringify({facts}):'离线验收响应。'},finish_reason:'stop'}],usage});
 const chunk=(delta,finish_reason=null)=>JSON.stringify({id:'qa-offline',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage}:{})});
 return new Response('data: '+chunk({role:'assistant',content:'离线验收响应。'})+'\\n\\ndata: '+chunk({},'stop')+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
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
qa.showSettings=()=>require(path.join(main,'platform','windows','create-aux-windows.js')).createSettingsWindow('memory');
qa.target=()=>require(path.join(main,'platform','interaction','active-chat-target.js')).activeChatTargetRegistry.getActive();
`);

const env = {};
for (const name of ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "NUMBER_OF_PROCESSORS"]) if (process.env[name]) env[name] = process.env[name];
Object.assign(env, { USERPROFILE: path.join(isolation, "synthetic-user"), APPDATA: path.join(isolation, "appdata"), LOCALAPPDATA: path.join(isolation, "localappdata"), TEMP: path.join(isolation, "temp"), TMP: path.join(isolation, "temp"), TMPDIR: path.join(isolation, "temp"), XDG_CACHE_HOME: path.join(isolation, "cache"), CI: "1" });
const git=spec=>cp.execFileSync("git",["rev-parse",spec],{cwd:repo,encoding:"utf8"}).trim();
assert.equal(cp.spawnSync("git",["diff","--quiet","HEAD","--"],{cwd:repo}).status,0,"The tested sources must match a local commit.");
const evidence = { head: git("HEAD"), tree: git("HEAD^{tree}"), output, checks: [], launches: [], screenshots: [], failures: [] };
let application, chat, settings;
const record = (name, detail = {}) => { evidence.checks.push({ name, ...detail }); console.log("CHECK", name); };
const eventually = async (read, check, label) => {
  for (let i = 0; i < 160; i++) { const value = await read(); if (check(value)) return value; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw Error(`QA_TIMEOUT: ${label}`);
};
const memoryState = () => settings.evaluate(() => window.memoryPanel.getState());
const automationState = () => settings.evaluate(() => window.memoryAutomation.state());
async function screenshot(name) { await settings.screenshot({ path: path.join(output, name) }); evidence.screenshots.push(name); }
async function open() {
  application = await electron.launch({ executablePath: require("electron"), args: [wrapper, "--firefly-profile=test", `--firefly-isolation-root=${path.join(isolation, "profile")}`], cwd: repo, env, timeout: 30000 });
  application.process().stdout?.on("data", data => fs.appendFileSync(path.join(output, "process.log"), data));
  application.process().stderr?.on("data", data => fs.appendFileSync(path.join(output, "process.log"), data));
  await eventually(() => application.evaluate(() => !!global.__memoryQa.ready), Boolean, "application ready");
  await application.evaluate(() => global.__memoryQa.showChat());
  chat = await eventually(async () => application.windows().find(page => page.url().includes("/react/")), Boolean, "chat window");
  chat.setDefaultTimeout(15000);
  await chat.waitForFunction(() => !!window.chatStore && !!window.agui);
  if (!permissionsOnly) {
    await application.evaluate(() => global.__memoryQa.showSettings());
    settings = await eventually(async () => application.windows().find(page => page.url().includes("/settings/")), Boolean, "settings window");
    settings.setDefaultTimeout(15000);
    await settings.locator("#memory-automation-language").waitFor();
  } else {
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
  const qa = await application.evaluate(() => ({ blocked: global.__memoryQa.blocked, dialogs: global.__memoryQa.dialogs, suppressed: global.__memoryQa.suppressed, requestKinds: global.__memoryQa.requests.map(r => r.kind) }));
  assert.deepEqual(qa.dialogs, []); evidence.launches.push(qa);
  const owned = application;
  const exit = new Promise(resolve => owned.process().once("exit", (code, signal) => resolve({ code, signal })));
  await owned.evaluate(({ app }) => { setImmediate(() => app.quit()); });
  let timer; const status = await Promise.race([exit, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("QA_OWN_PROCESS_DID_NOT_EXIT")), 15000); })]).finally(() => clearTimeout(timer));
  assert.equal(status.code, 0); application = undefined; record("owned-process-and-worker-closed", status);
}
async function turn(text, { temporary = false } = {}) {
  const mode = chat.locator('.ff-mode-switch [data-mode="chat"]:visible').first();
  if ((await mode.getAttribute("aria-checked")) !== "true") {
    await mode.click();
    await eventually(() => mode.getAttribute("aria-checked"), value => value === "true", "explicit Chat mode selection");
  }
  console.log("STEP", temporary ? "new temporary chat" : "new Chat draft");
  const previous = await application.evaluate(() => global.__memoryQa.target()?.sessionId);
  await chat.getByRole("button", { name: temporary ? "临时聊天" : "新对话", exact: true }).click();
  // New-chat opens a draft; the real session and its Main target exist only after first submit.
  await chat.evaluate(() => { window.__phase3Events = []; });
  const before = await application.evaluate(() => global.__memoryQa.requests.length);
  const input = chat.locator("textarea").first(); await input.fill(text); await input.press("Enter");
  console.log("STEP", "submitted synthetic user text");
  const events = await eventually(() => chat.evaluate(() => window.__phase3Events), events => events.some(event => ["RUN_FINISHED", "RUN_ERROR"].includes(event.type)), "terminal AG-UI event");
  const terminal = events.find(event => ["RUN_FINISHED", "RUN_ERROR"].includes(event.type)); assert.equal(terminal.type, "RUN_FINISHED", JSON.stringify(terminal));
  const target = await eventually(() => application.evaluate(() => global.__memoryQa.target()), target => target?.mode === "chat" && target.sessionId !== previous, "submitted chat UI target");
  const session = { id: target.sessionId }; await chat.evaluate(({ id, title }) => window.chatStore.rename(id, title), { id: session.id, title: `Offline phase3 ${evidence.checks.length}` });
  const requests = await eventually(() => application.evaluate((_electron, start) => global.__memoryQa.requests.slice(start), before), requests => requests.some(request => request.kind === "chat"), "actual model request");
  const request = requests.find(request => request.kind === "chat").body;
  record("real-ui-turn-finished", { sessionId: session.id, temporary, runId: terminal.runId }); return request;
}
function selected(request, assertion) {
  const messages = request.messages || [], memory = messages.find(message => typeof message.content === "string" && message.content.startsWith("User-stated memory with source and time metadata") && message.content.includes(assertion));
  assert.ok(memory, `No selected memory: ${assertion}`); assert.equal(memory.role, "user");
  assert.ok(messages.filter(message => message.role === "system").every(message => !JSON.stringify(message).includes(assertion)));
}
async function refreshEntries() { await settings.reload(); await settings.locator("#memory-entries-body").waitFor(); }
const card = assertion => settings.locator("#memory-entries-body article").filter({ has: settings.locator("h3", { hasText: assertion }) });


(async () => {
  console.log("OUTPUT", output);
  try {
    await open();
    if (!permissionsOnly) {
      await turn(seeds[0][0]);
      const candidate = (await eventually(memoryState, s => s.candidates.some(c => c.reviewState === "ready"),
        "synthetic direct fact")).candidates.find(c => c.reviewState === "ready");
      await refreshEntries();
      const row = card(candidate.assertion);
      await row.locator('[data-memory-action="confirm"]').click();
      const fact = (await eventually(memoryState, s => s.facts.some(f => f.factId && f.assertion === candidate.assertion),
        "confirmed fact on the real settings IPC")).facts.find(f => f.assertion === candidate.assertion);
      await refreshEntries();
      await card(candidate.assertion).locator('[data-memory-action="pin"]').click();
      const pinned = await eventually(memoryState, s => s.facts.some(f => f.factId === fact.factId && f.recall?.pinned),
        "pinned from the settings button");
      assert.equal(pinned.facts.find(f => f.factId === fact.factId).recall.visibility, "normal");
      await settings.locator('[data-memory-view="graph"]').click();
      await settings.locator('.memory-graph__node .memory-graph__dot[r="5"]').first().waitFor();
      await screenshot("01-star-map-pinned.png"); record("actual-star-map-uses-the-pinned-recall-projection");
      await close(); await open();
      assert.equal((await memoryState()).facts.find(f => f.factId === fact.factId)?.recall?.pinned, true);
      record("pin-survives-Electron-and-SQLite-reopen");
    } else {
      assert.equal(await chat.locator(".ff-permission-control:visible").count(), 0);
      record("chat-does-not-expose-project-permissions");
    }

    const mode = chat.locator('.ff-mode-switch [data-mode="work"]:visible').first();
    await mode.click(); await eventually(() => mode.getAttribute("aria-checked"),value=>value==="true","explicit Work mode selection");
    const shield = chat.locator(".ff-permission-control:visible").first();
    const region = chat.locator(".ff-permission-panel__project:visible");
    await shield.click();
    await region.getByText("绑定工作区后才能管理项目经验权限。").waitFor();
    assert.equal(await region.getByRole("switch").count(), 0);
    await shield.click();
    record("work-welcome-without-binding-only-shows-help");
    await chat.locator(".ff-composer__workspace:visible").first().click();
    await eventually(() => chat.locator(".ff-composer__workspace:visible").first().innerText(),
      label => label.includes("project-a"), "real workspace binding selected");
    await chat.evaluate(() => { window.__phase3Events = []; });
    const input = chat.locator("textarea").first(); await input.fill("Please respond with an offline acknowledgment."); await input.press("Enter");
    const events = await eventually(() => chat.evaluate(() => window.__phase3Events),
      events => events.some(e => ["RUN_FINISHED", "RUN_ERROR"].includes(e.type)), "real Work session committed");
    assert.equal(events.find(e => ["RUN_FINISHED","RUN_ERROR"].includes(e.type)).type, "RUN_FINISHED");
    const arrow = chat.locator(".ff-open-workspace__chevron:visible").first();
    await arrow.click();
    const opener = chat.locator(".ff-open-workspace__menu:visible");
    await opener.getByRole("menuitem").first().waitFor();
    assert.equal(await opener.getByRole("switch").count(), 0);
    assert.equal(await opener.getByRole("menuitemcheckbox").count(), 0);
    assert.ok(!(await opener.innerText()).includes("经验权限"));
    assert.equal(await chat.evaluate(() => typeof window.openInApp.projectLessonGrant), "undefined");
    await arrow.click();
    record("open-method-menu-only-lists-apps");
    await shield.click();
    const globalTier = chat.locator('.ff-permission-panel__options [role="radio"][aria-checked="true"]:visible');
    const auto = chat.locator('.ff-permission-panel__footer [role="switch"]:visible');
    const beforeTier = await globalTier.innerText(), beforeAuto = await auto.getAttribute("aria-checked");
    const writer = region.getByRole("switch", { name: "允许将已验证的修复写入项目经验" });
    const reader = region.getByRole("switch", { name: "允许将本项目已验证经验提供给当前模型" });
    await writer.waitFor(); await reader.waitFor();
    await region.getByText("项目：project-a · 模型：openai/gpt-6.1-sol").waitFor();
    assert.equal(await writer.getAttribute("aria-checked"), "false");
    assert.equal(await reader.getAttribute("aria-checked"), "false");
    await writer.click(); await eventually(() => writer.getAttribute("aria-checked"), v => v === "true", "project write permission stored");
    assert.equal(await reader.getAttribute("aria-checked"), "false");
    await reader.click(); await eventually(() => reader.getAttribute("aria-checked"), v => v === "true", "separate read permission stored");
    assert.equal(await globalTier.innerText(), beforeTier);
    assert.equal(await auto.getAttribute("aria-checked"), beforeAuto);
    record("work-shield-grants-read-and-write-independently-without-changing-global-tier");
    if (!permissionsOnly) {
      await chat.locator(".ff-permission-panel__option.is-full:visible").click();
      await chat.locator(".ff-permission-control.is-full:visible").first().waitFor();
      await chat.evaluate(() => { window.__phase3Events = []; });
      await input.fill("P3-2 offline verification fixture"); await input.press("Enter");
      const verified = await eventually(() => chat.evaluate(() => window.__phase3Events),
        events => events.some(e => ["RUN_FINISHED", "RUN_ERROR"].includes(e.type)), "real governed Work fixture completed");
      assert.equal(verified.find(e => ["RUN_FINISHED", "RUN_ERROR"].includes(e.type)).type, "RUN_FINISHED");
      const verification = await application.evaluate(() => global.__memoryQa.verification);
      assert.equal(verification?.[0]?.passed,false);
      assert.ok(verification?.[0]?.exitCode>0);
      assert.equal(verification?.[1]?.success,true);
      assert.equal(verification?.[2]?.passed,true);
      assert.equal(verification?.[2]?.exitCode,0);
      const written = path.join(fixtureRoot,".firefly","learned-rules.md");
      await eventually(() => fs.existsSync(written)&&fs.readFileSync(written,"utf8"), body => typeof body==="string"&&body.includes("typecheck"), "actual Main idle post-run write");
      assert.equal(fs.existsSync(path.join(fixtureRoot,".gitignore")),false);
      record("actual-Work-dispatch-fails-repairs-verifies-and-commits-rules", {verification});
      await shield.click();
    }
    await writer.click(); await eventually(() => writer.getAttribute("aria-checked"), v => v === "false", "project write permission revoked");
    assert.equal(await reader.getAttribute("aria-checked"), "true");
    if (!permissionsOnly) assert.ok(fs.readFileSync(path.join(fixtureRoot, ".firefly", "learned-rules.md"), "utf8").includes("typecheck"));
    record("revoking-work-write-does-not-revoke-read");
    if (permissionsOnly) {
      await shield.click();
      const oldWork = await application.evaluate(() => global.__memoryQa.target()?.sessionId);
      const code = chat.locator('.ff-mode-switch [data-mode="code"]:visible').first();
      await code.click();
      await eventually(() => code.getAttribute("aria-checked"), v => v === "true", "explicit Code mode selection");
      await chat.locator(".ff-composer__workspace:visible").first().click();
      await eventually(() => chat.locator(".ff-composer__workspace:visible").first().innerText(),
        label => label.includes("project-a"), "same workspace selected in Code");
      await chat.evaluate(() => { window.__phase3Events = []; });
      await input.fill("Please acknowledge the isolated Code workspace."); await input.press("Enter");
      const codeEvents = await eventually(() => chat.evaluate(() => window.__phase3Events),
        list => list.some(e => ["RUN_FINISHED", "RUN_ERROR"].includes(e.type)), "real Code session committed");
      assert.equal(codeEvents.find(e => ["RUN_FINISHED","RUN_ERROR"].includes(e.type)).type, "RUN_FINISHED");
      await eventually(() => application.evaluate(() => global.__memoryQa.target()),
        value => value?.mode === "code" && value.sessionId !== oldWork, "real Code Main target");
      await shield.click();
      await writer.waitFor(); await reader.waitFor();
      await region.getByText("项目：project-a · 模型：openai/gpt-6.1-sol").waitFor();
      assert.equal(await writer.getAttribute("aria-checked"), "false");
      assert.equal(await reader.getAttribute("aria-checked"), "true");
      await reader.click(); await eventually(() => reader.getAttribute("aria-checked"), v => v === "false", "same project read permission can be revoked from Code");
      assert.equal(await writer.getAttribute("aria-checked"), "false");
      record("code-shield-reads-the-same-project-and-independently-revokes-read");
      const requests = await application.evaluate(() => global.__memoryQa.requests.map(x=>x.kind));
      assert.deepEqual(requests, ["chat", "chat"]);
      const shown = await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().map(w => w.isVisible() || w.isFocused()));
      assert.ok(shown.length > 0 && !shown.some(Boolean), "synthetic GUI stays hidden and unfocused");
      record("only-two-local-model-stub-requests");
    } else {
      await chat.screenshot({ path: path.join(output, "02-independent-project-permissions.png") });
    }
    await close(); record("p3-2-dreaming-electron-closure");
  } catch (error) {
    evidence.failures.push({message:error.message,stack:error.stack}); process.exitCode=1;
    if (application) {try {evidence.diagnostic=await application.evaluate(()=>global.__memoryQa);evidence.renderer=chat&&await chat.locator("body").innerText()}catch{}}
  } finally {
    if (application) {try{await application.close()}catch{}}
    fs.writeFileSync(path.join(output,"result.json"),JSON.stringify(evidence,null,2));
    console.log("RESULT",JSON.stringify({output,head:evidence.head,tree:evidence.tree,checks:evidence.checks.length,failures:evidence.failures.map(f=>f.message)}));
  }
})();
