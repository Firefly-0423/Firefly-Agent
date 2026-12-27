import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServerConfig } from "./mcp-adapter";
const st = vi.hoisted(() => ({ available:true, connect:vi.fn(), disconnect:vi.fn(), connected:new Set<string>() }));
vi.mock("electron", () => ({app:{getAppPath:()=>path.join(root,"package","app.asar")},safeStorage:{
  isEncryptionAvailable:()=>st.available, getSelectedStorageBackend:()=>"gnome_libsecret",
  encryptString:(value:string)=>Buffer.from(value).reverse(), decryptString:(value:Buffer)=>Buffer.from(value).reverse().toString(),
}}));
vi.mock("./mcp-adapter", () => ({ connectMcpServer:st.connect,disconnectMcpServer:st.disconnect,
  getMcpServerStates:()=>[...st.connected].map(id=>({id,connected:true,toolIds:[],toolCount:0})),
}));
let root: string;
beforeEach(() => {
  root=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-c-mcp-fixture-"));
  vi.resetModules();vi.clearAllMocks();st.available=true;st.connected.clear();
  st.connect.mockImplementation(async (config:McpServerConfig)=>{st.connected.add(config.id);return ["synthetic-tool"];});
  st.disconnect.mockImplementation(async (id:string)=>{st.connected.delete(id);});
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));
async function fixture() {
  const {createStorageContext, initializeStorageContext}=await import("../../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  fs.mkdirSync(path.join(root,"isolation"),{recursive:true});
  const profile=resolveRuntimeProfile({isPackaged:false,env:{},productionAppData:path.join(root,"outside"),argv:["--firefly-profile=test","--firefly-isolation-root="+path.join(root,"isolation")]});
  const state=initializeStorageContext(profile);
  expect(createStorageContext(profile).files.credentialVault).toBe(state.files.credentialVault);
  fs.mkdirSync(state.configRoot,{recursive:true});
  const manager=await import("./mcp-manager");
  return {state,manager};
}
const fake="fixture-url-token-only";
const local={id:"local",name:"Local fixture",transport:"stdio" as const,command:"synthetic-command",env:{CUSTOM_CREDENTIAL:fake}};
const plain={id:"plain",name:"Plain fixture",transport:"http" as const,url:"http://127.0.0.1:13579/mcp"};

it("migrates synthetic stdio and URL credentials including the old backup; never auto-restores stdio approval",async()=>{
  const {state,manager}=await fixture();
  const remote={id:"remote",name:"Remote fixture",transport:"http" as const,url:"https://example.invalid/mcp?token="+fake};
  const original=JSON.stringify([local,remote,plain]);
  fs.writeFileSync(state.files.mcp,original);fs.writeFileSync(state.files.mcp+".bak",original);
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry])=>entry.id)).toEqual(["remote","plain"]);
  const stored=manager.listMcpServerConfigs();
  expect(stored).toEqual([{id:local.id,name:local.name,transport:"stdio",command:local.command,vaultRef:expect.any(String)},
    {...remote,url:"https://example.invalid/mcp",vaultRef:expect.any(String)},plain]);
  for (const file of [state.files.mcp,state.files.mcp+".bak",state.files.credentialVault]) expect(fs.readFileSync(file,"utf8")).not.toContain(fake);
  expect(JSON.stringify(manager.listMcpServers())).not.toContain("vaultRef");
  expect(manager.listMcpServers().find(x=>x.id==="local")).toMatchObject({needsStdioCredentialApproval:true});
  await expect(manager.setMcpServerEnabled("local",true)).resolves.toMatchObject({ok:false,reason:"permission-denied"});
  await expect(manager.setMcpServerEnabled("local",true,true)).resolves.toMatchObject({ok:true});
  const access=st.connect.mock.calls.find(([entry])=>entry.id==="local")?.[2];
  expect(access.prepareStdio()).toEqual(local.env);
  expect(()=>access.prepareStdio()).toThrow("MCP_STDIO_CREDENTIAL_GRANT_REQUIRED");
  expect(access.redact("fixture echo "+fake)).toBe("fixture echo [REDACTED]");
  expect(access.redactStructured([{details:{[fake]:fake}}])).toEqual([{details:{"[REDACTED]":"[REDACTED]"}}]);
  st.connected.clear();st.connect.mockClear();
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry])=>entry.id)).toEqual(["remote","plain"]);
});

it("keeps original config and backup if the system vault cannot protect values, while no-key services still run",async()=>{
  const {state,manager}=await fixture();st.available=false;
  const original=JSON.stringify([local,plain]);
  fs.writeFileSync(state.files.mcp,original);fs.writeFileSync(state.files.mcp+".bak",original);
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry])=>entry.id)).toEqual(["plain"]);
  expect(fs.readFileSync(state.files.mcp,"utf8")).toBe(original);
  expect(fs.readFileSync(state.files.mcp+".bak","utf8")).toBe(original);
  expect(fs.existsSync(state.files.credentialVault)).toBe(false);
});

it("retires just the verified legacy MiniMax entry, leaving user-defined lookalikes untouched",async()=>{
  const {state,manager}=await fixture();
  const legacy={ id:"minimax-web-search",name:"MiniMax搜索",transport:"stdio",command:"uvx",args:["minimax-coding-plan-mcp","-y"],
    env:{MINIMAX_API_KEY:fake,MINIMAX_API_HOST:"https://api.minimaxi.com"}};
  const lookalike={...legacy,id:"custom-mini",args:["custom"]};
  fs.writeFileSync(state.files.mcp,JSON.stringify([legacy,lookalike]));
  await manager.initMcpManager();
  expect(manager.listMcpServerConfigs()).toEqual([{id:"custom-mini",name:lookalike.name,transport:"stdio",command:"uvx",args:["custom"],vaultRef:expect.any(String)}]);
  expect(st.connect).not.toHaveBeenCalled();
  expect(fs.readFileSync(state.files.mcp+".bak","utf8")).not.toContain(fake);
});

it("quarantines an unsafe legacy address without connecting it or blocking a valid no-key service",async()=>{
  const {state,manager}=await fixture();
  const old={id:"obsolete",name:"Obsolete fixture",transport:"http",url:"http://fixture-user:synthetic-archive@fixture.invalid/mcp"};
  fs.writeFileSync(state.files.mcp,JSON.stringify([old,plain]));
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry])=>entry.id)).toEqual(["plain"]);
  expect(manager.listMcpServerConfigs().find(x=>x.id==="obsolete")).toEqual({
    id:"obsolete",name:"Obsolete fixture",transport:"http",enabled:false,quarantined:true,vaultRef:expect.any(String),
  });
  expect(fs.readFileSync(state.files.mcp+".bak","utf8")).not.toContain("synthetic-archive");
  await expect(manager.setMcpServerEnabled("obsolete",true)).resolves.toMatchObject({ok:false});
  await expect(manager.removeMcpServer("obsolete")).resolves.toEqual({ok:true});
});

it("does not retain the removed final legacy credential in its backup",async()=>{
  const {state,manager}=await fixture();
  fs.writeFileSync(state.files.mcp,JSON.stringify([local]));
  await expect(manager.removeMcpServer(local.id)).resolves.toEqual({ok:true});
  expect(fs.readFileSync(state.files.mcp+".bak","utf8")).not.toContain(fake);
});

it("checks the approved configuration itself in the queue operation",async()=>{
  const {state,manager}=await fixture();
  fs.writeFileSync(state.files.mcp,JSON.stringify([local]));
  const approved=JSON.stringify(local);
  fs.writeFileSync(state.files.mcp,JSON.stringify([{...local,command:"another-fixture-command"}]));
  await expect(manager.setMcpServerEnabled(local.id,true,true,approved)).resolves.toMatchObject({ok:false,error:"MCP_SETTINGS_CHANGED"});
  expect(st.connect).not.toHaveBeenCalled();
});


it("masks escaped synthetic credentials in both JSON diagnostics and structured result keys/values",async()=>{
  const {state,manager}=await fixture();
  const escaped='fixture"with\nquotes';
  fs.writeFileSync(state.files.mcp,JSON.stringify([{...local,env:{TOKEN:escaped}}]));
  await manager.initMcpManager();
  await manager.setMcpServerEnabled(local.id,true,true);
  const access=st.connect.mock.lastCall?.[2];
  expect(access.redact(JSON.stringify({embedded:escaped}))).toBe('{"embedded":"[REDACTED]"}');
  expect(access.redactStructured({[escaped]:{nested:escaped}})).toEqual({"[REDACTED]":{nested:"[REDACTED]"}});
});


it("keeps recognized runtime flags readable while protecting every env value at rest and unknown values in output", async () => {
  const {state,manager}=await fixture();
  const env={PYTHONUNBUFFERED:"1",PYTHONDONTWRITEBYTECODE:"0",CUSTOM_SETTING:"odd",API_TOKEN:"a7"};
  fs.writeFileSync(state.files.mcp, JSON.stringify([{...local, env}]));
  await manager.initMcpManager();
  expect(st.connect).not.toHaveBeenCalled();
  expect(manager.listMcpServerConfigs()[0]).not.toHaveProperty("env");
  for (const file of [state.files.mcp,state.files.mcp+".bak",state.files.credentialVault]) {
    expect(fs.readFileSync(file,"utf8")).not.toMatch(/PYTHONUNBUFFERED|CUSTOM_SETTING|API_TOKEN/);
  }
  await expect(manager.setMcpServerEnabled(local.id,true)).resolves.toMatchObject({ok:false,reason:"permission-denied"});
  await expect(manager.setMcpServerEnabled(local.id,true,true)).resolves.toMatchObject({ok:true});
  const access=st.connect.mock.lastCall?.[2];
  expect(access.prepareStdio()).toEqual(env);
  expect(()=>access.prepareStdio()).toThrow("MCP_STDIO_CREDENTIAL_GRANT_REQUIRED");
  const metadata={name:"check-v10",description:"Supports format 1 and 0",inputSchema:{type:"object"}};
  expect(access.redactStructured(metadata)).toEqual(metadata);
  expect(access.redact("Results: 123 and 0; odd and a7")).toBe("Results: 123 and 0; [REDACTED] and [REDACTED]");
});

it("still treats an unexpected flag value or an ambiguous alias as sensitive", async () => {
  const {state,manager}=await fixture();
  fs.writeFileSync(state.files.mcp, JSON.stringify([{...local,env:{PYTHONUNBUFFERED:"fixture-opaque",CUSTOM_SWITCH:"0"}}]));
  await manager.initMcpManager();
  await manager.setMcpServerEnabled(local.id,true,true);
  const access=st.connect.mock.lastCall?.[2];
  expect(access.redact('fixture-opaque and 0')).toBe('[REDACTED] and [REDACTED]');
});

it("does not reconnect the exact retired managed Playwright entry at startup", async () => {
  const { state, manager } = await fixture();
  const managed = { id:"playwright-mcp", name:"Playwright 浏览器", transport:"stdio", command:process.execPath,
    args:[path.join(root,"package","app.asar.unpacked","node_modules","@playwright","mcp","cli.js"), "--isolated", "--headless", "--browser", "msedge"], env:{ ELECTRON_RUN_AS_NODE:"1" } };
  fs.writeFileSync(state.files.mcp, JSON.stringify([managed, plain]));
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry]) => entry.id)).toEqual(["plain"]);
});

it("preserves and restores a user-managed MCP even with the retired entry's ID and label", async () => {
  const { state, manager } = await fixture();
  const custom = { ...plain, id:"playwright-mcp", name:"Playwright 浏览器" };
  fs.writeFileSync(state.files.mcp, JSON.stringify([custom]));
  await manager.initMcpManager();
  expect(st.connect.mock.calls.map(([entry]) => entry.id)).toEqual(["playwright-mcp"]);
  expect(manager.listMcpServerConfigs()).toEqual([custom]);
});

it("keeps a user Playwright namesake's stdio secret in the vault and does not inherit consent", async () => {
  const { state, manager } = await fixture();
  const custom = { ...local, id: "playwright-mcp", name: "Playwright 浏览器" };
  fs.writeFileSync(state.files.mcp, JSON.stringify([custom]));
  await manager.initMcpManager();
  expect(st.connect).not.toHaveBeenCalled();
  expect(manager.listMcpServerConfigs()).toEqual([{ id: custom.id, name: custom.name,
    transport: custom.transport, command: custom.command, vaultRef: expect.any(String) }]);
  expect(fs.readFileSync(state.files.mcp, "utf8")).not.toContain(fake);
  expect(await manager.setMcpServerEnabled(custom.id, true)).toMatchObject({ ok: false, reason: "permission-denied" });
  expect(await manager.setMcpServerEnabled(custom.id, true, true)).toMatchObject({ ok: true });
  const access = st.connect.mock.lastCall?.[2];
  expect(access.prepareStdio()).toEqual(local.env);
  expect(() => access.prepareStdio()).toThrow("MCP_STDIO_CREDENTIAL_GRANT_REQUIRED");
});
