import { expect, it, vi } from "vitest";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import { createProductionModelRegistry } from "./production-model-registry";
import type { ModelSettings } from "../../model/config/model-settings";
function settings():ModelSettings {return {provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1",model:"openai/gpt-6-luna",apiKey:"synthetic-only",explicitTransport:"responses",contextWindowTokens:128000,chatRequestTimeoutSec:300,modelProfiles:[{id:"luna",provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1",model:"openai/gpt-6-luna",apiKey:"synthetic-only",explicitTransport:"responses"}],defaultModelProfileId:"luna"} as ModelSettings}
it("binds the saved nondefault model without mutating settings or using diagnostic budgets",()=>{
 const value=settings(),before=JSON.stringify(value),registry=createProductionModelRegistry({settings:()=>value});
 const binding=registry.bind("luna");expect(binding.profileId).toBe("luna");expect(binding.config.model).toBe("openai/gpt-6-luna");
 expect(binding.budget).toMatchObject({admissionMode:"bounded",maxContextTokens:128000,reservedOutputTokens:8192,safetyMarginTokens:512});
 expect(binding.counter.capability.mode).toBe("estimate");expect(JSON.stringify(value)).toBe(before);
});
it("continuation scope binds the actual credential, profile epoch, endpoint, account, session, origin row and payload",()=>{
 const value=settings(),registry=createProductionModelRegistry({settings:()=>value}),other=createProductionModelRegistry({settings:()=>value});
 const tuple=["account","actor","session","physical-lineage","row","material"], profile=value.modelProfiles![0];
 const first=registry.bind("luna").signContinuation!(tuple);
 expect(first).toMatch(/^[0-9a-f]{64}$/);
 expect(registry.bind("luna").signContinuation!(tuple)).toBe(first);
 expect(other.bind("luna").signContinuation!(tuple)).not.toBe(first);
 for (const i of tuple.keys()) {
   expect(registry.bind("luna").signContinuation!(tuple.map((v,j)=>i===j?v+"-other":v))).not.toBe(first);
 }
 value.modelProfiles!.push({...profile,id:"other"});
 expect(registry.bind("other").signContinuation!(tuple)).not.toBe(first);
 for (const change of [{model:"other-model"},{apiKey:"synthetic-other"},{baseUrl:"https://other-fixture.invalid/v1"},{provider:"other-fixture"}]) {
   const prev={...profile},before=registry.bind("luna").signContinuation!(tuple); Object.assign(profile,change);
   expect(registry.bind("luna").signContinuation!(tuple)).not.toBe(before);
   Object.assign(profile,prev);
   expect(registry.bind("luna").signContinuation!(tuple)).not.toBe(before);
 }
 registry.close();other.close();
});
it("keeps the 367K summary trigger separate from the measured 1M hard budget and preserves override precedence",()=>{
 const value=settings(); value.contextWindowTokens=1_000_000;
 const registry=createProductionModelRegistry({settings:()=>value});
 expect(registry.bind("luna").budget).toMatchObject({maxSTokens:991_296,softCompactTriggerTokens:367_000});
 value.targetCompactWindowTokens=480_000;
 value.modelProfiles![0].targetCompactWindowTokens=320_000;
 expect(registry.bind("luna").budget.softCompactTriggerTokens).toBe(287_000);
 expect(registry.bind("luna",undefined,undefined,{sessionTargetCompactTokens:290_000,mode:"work"}).budget).toMatchObject({
   maxSTokens:991_296,softCompactTriggerTokens:257_000,minRecentCompleteTurns:5,
 });
});
it("rejects missing profiles instead of silently falling back to top-level settings",()=>{
 const registry=createProductionModelRegistry({settings});expect(registry.profile("missing")).toBeNull();expect(()=>registry.bind("missing")).toThrow("MEMORY_RUN_PROFILE_DENIED");
});
it("revokes old bindings for key, context-window and account changes without logging values",()=>{
 const value=settings(),registry=createProductionModelRegistry({settings:()=>value}),old=registry.bind("luna");
 value.modelProfiles![0].apiKey="changed-synthetic-only";
 expect(()=>old.assertCurrent()).toThrow("MEMORY_RUN_PROFILE_CHANGED");expect(registry.bind("luna").revision).toBeGreaterThan(old.revision);
 const next=registry.bind("luna");value.contextWindowTokens=96000;expect(()=>next.assertCurrent()).toThrow("MEMORY_RUN_PROFILE_CHANGED");
});
it("explicit invalidation prevents delete/recreate with identical bytes from reviving a binding",()=>{
 const registry=createProductionModelRegistry({settings}),old=registry.bind("luna");registry.invalidate();expect(()=>old.assertCurrent()).toThrow("MEMORY_RUN_PROFILE_CHANGED");
});
it("uses the actual Anthropic output reserve without changing the caller wire limit",()=>{
 const value=settings();value.modelProfiles![0].explicitTransport="anthropic";
 const binding=createProductionModelRegistry({settings:()=>value}).bind("luna");expect(binding.budget.reservedOutputTokens).toBe(32768);
});
it.each(["https://openrouter.ai/api/v1","https://api.openai.com/v1","https://synthetic.invalid/v1"])("counts the real factory adapter request for service identity %s",async baseUrl=>{
 const value=settings();value.modelProfiles![0].baseUrl=baseUrl;
 const binding=createProductionModelRegistry({settings:()=>value}).bind("luna"),{prepareModelCall}=await import("../../model/providers/prepared-model-call");
 const {providerId,model,transport,framingVersion}=binding.counter.capability;
 const prepared=prepareModelCall(binding.adapter,{model,messages:[{role:"user",content:"synthetic"}],stream:false},binding.config,{providerId,model,transport,framingVersion});
 expect(await binding.counter.count(prepared.request)).toBeGreaterThan(0);
});
it("preserves an existing no-auth local model profile",()=>{
 const value=settings();Object.assign(value.modelProfiles![0],{provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434/v1",model:"local-model",apiKey:"",explicitTransport:"openai",contextWindowTokens:16_384});
 const binding=createProductionModelRegistry({settings:()=>value}).bind("luna");expect(binding.config.apiKey).toBe("");expect(binding.config.model).toBe("local-model");
});
it("binds the same config the chat, work and proactive paths send for a profile with reasoning levels",async()=>{
 const {resolveModelSettingsProfile}=await import("../../model/config/model-settings");
 const {vendorConfigFromSettings}=await import("../../model/providers/vendor-config");
 const {copyResponseJson}=await import("../../model/providers/response-request-snapshot");
 const value=settings();Object.assign(value.modelProfiles![0],{reasoning:{mode:"on",effort:"low"},reasoningLevels:{efforts:["low","high","max"]}});
 const bound=createProductionModelRegistry({settings:()=>value}).bind("luna").config;
 const sent=vendorConfigFromSettings(resolveModelSettingsProfile(value,"luna"));
 expect(sent.reasoningLevels).toEqual({efforts:["low","high","max"]});
 expect(JSON.stringify(copyResponseJson(sent,true))).toBe(JSON.stringify(copyResponseJson(bound,true)));
});
it.each([
 {name:"local default, unset cloud profile",top:{provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434/v1",contextWindowTokens:32768},profile:{provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1"},window:1_000_000},
 {name:"cloud default, unset cloud profile",top:{provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1",contextWindowTokens:128000},profile:{provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1"},window:128000},
 {name:"local default, local profile with its own window",top:{provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434/v1",contextWindowTokens:32768},profile:{provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434/v1",contextWindowTokens:65536},window:65536},
])("budgets the same window the chat path resolves: $name",async({top,profile,window})=>{
 const {resolveModelSettingsProfile}=await import("../../model/config/model-settings");
 const value=settings();Object.assign(value,top);Object.assign(value.modelProfiles![0],{explicitTransport:"openai",...profile});
 expect(createProductionModelRegistry({settings:()=>value}).bind("luna").budget.maxContextTokens).toBe(window);
 expect(resolveModelSettingsProfile(value,"luna").contextWindowTokens).toBe(window);
});

it("does not admit an unknown local budget until Main supplies a window for this run",()=>{
 const value=settings();Object.assign(value.modelProfiles![0],{provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434/v1",explicitTransport:"openai"});
 const registry=createProductionModelRegistry({settings:()=>value});
 expect(registry.profile("luna")?.id).toBe("luna");
 expect(()=>registry.bind("luna")).toThrow("MEMORY_RUN_PROFILE_DENIED");
 expect(registry.bind("luna",2048).budget).toMatchObject({maxContextTokens:2048,reservedOutputTokens:512,safetyMarginTokens:128});
 expect(()=>registry.bind("luna")).toThrow("MEMORY_RUN_PROFILE_DENIED");
});

it("never uses a pending local capacity probe for a replaced profile", async () => {
 const value=settings();
 Object.assign(value.modelProfiles![0],{provider:getCustomEndpointProvider("local"),baseUrl:"http://127.0.0.1:11434/v1",model:"old-model"});
 const registry=createProductionModelRegistry({settings:()=>value});
 let respond!:(response:Response)=>void;
 const probe=vi.fn(()=>new Promise<Response>(resolve=>{respond=resolve}));
 vi.stubGlobal("fetch",probe);
 try {
  const pending=registry.bindForExtraction("luna");
  expect(probe).toHaveBeenCalledTimes(1);
  value.modelProfiles![0].model="replacement-model";
  respond(Response.json({models:[{name:"old-model",context_length:8192}]}));
  await expect(pending).rejects.toThrow("MEMORY_RUN_PROFILE_CHANGED");
  expect(()=>registry.bind("luna")).toThrow("MEMORY_RUN_PROFILE_DENIED");
 } finally {vi.unstubAllGlobals()}
});
it("requires native Ollama allocation or explicit numCtx rather than a generic context window", async () => {
  const value = settings();
  const profile = value.modelProfiles![0];
  Object.assign(profile, { provider: getCustomEndpointProvider("local"), baseUrl: "http://127.0.0.1:11434", explicitTransport: "ollama-native", contextWindowTokens: 8192 });
  const registry = createProductionModelRegistry({ settings: () => value });
  expect(() => registry.bind("luna")).toThrow("MEMORY_RUN_PROFILE_DENIED");
  expect(() => registry.bind("luna", 2048)).toThrow("MEMORY_RUN_PROFILE_DENIED");
  const { resolveRunContextCapacity } = await import("../../model/config/ollama-show");
  const proof = await resolveRunContextCapacity(profile, async () => 2048);
  expect(() => registry.bind("luna", 2048, { ...proof })).toThrow("MEMORY_RUN_PROFILE_DENIED");
  expect(registry.bind("luna", 4096, proof).budget.maxContextTokens).toBe(2048);
  profile.model = "other-synthetic-model";
  expect(() => registry.bind("luna", 2048, proof)).toThrow("MEMORY_RUN_PROFILE_DENIED");
  Object.assign(profile, { ollamaNative: { numCtx: 16384 } });
  expect(registry.bind("luna").budget.maxContextTokens).toBe(8192);
});
