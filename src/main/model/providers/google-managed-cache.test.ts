import {frameSkillText} from "../prompt/skill-budget";
import { afterEach, expect, it, vi } from "vitest";
import { getAdapterForConfig } from "./index";
import { supportsGoogleExplicitContextCache } from "../../../shared/api-endpoint";
import { planGoogleCacheForRequest, planManagedGoogleCache, readManagedGoogleCache, sendManagedGoogleCache } from "./google-managed-cache";
import { composePromptLayers, captureStableSystemCacheProof } from "../prompt/prompt-layers";
import { dispatchPreparedModelCall, prepareModelCall } from "./prepared-model-call";
import { resolveMemoryCounter } from "../../agent/memory-runtime/model-counting";
import type { ChatRequest, VendorConfig } from "./types";

const config = {
  provider: "Gemini（Google）", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  explicitTransport: "google-genai", model: "gemini-3-flash-preview", apiKey: "synthetic-secret",
  profileId: "profile-fixture", googleContextCaching: true,
} as const satisfies VendorConfig & { googleContextCaching: boolean };
const stable = "Only static product instructions.";
const request: ChatRequest = {
  model: config.model, messages: [{ role: "system", content: stable }, { role: "user", content: "do NOT put in cache" }],
  tools: [{ name: "fixture", description: "A synthetic tool", parameters: { type: "object" } }],
};
const adapter = getAdapterForConfig(config);
const stableProof = captureStableSystemCacheProof({ ...request, messages: composePromptLayers({ stablePrefix: stable }, []).messages })!;
const readWire = (cfg = config as VendorConfig, req = request) => JSON.parse(adapter.buildStreamRequest(req, cfg).body);
const authorize = (_: unknown, send: () => Promise<Response>) => send();
function resource(name = "cachedContents/fixture", model = "models/" + config.model) {
  return Response.json({ name, model, expireTime: new Date(Date.now() + 300000).toISOString(), usageMetadata: { totalTokenCount: 100 } });
}

it("P24 caches the exact projected small stable catalog, never its private frame, body, truncation or dynamic suffix",()=>{
 const input=(layer:string,runtime="live note")=>({...request,messages:composePromptLayers({stablePrefix:stable+"\n"+layer,runtimeContext:runtime},[]).messages});
 const small=input(frameSkillText("catalog","tiny reviewed catalog"));
 const wire=(r:ChatRequest)=>JSON.parse(getAdapterForConfig(config).buildRequest(r,config).body);
 const proof=captureStableSystemCacheProof(small);expect(proof).toBeDefined();
 const plan=planManagedGoogleCache(config,wire(small),proof!);expect(plan.body).toContain("tiny reviewed catalog");expect(plan.body).not.toMatch(/firefly\.skill|live note/);
 expect(planManagedGoogleCache(config,wire(input(frameSkillText("catalog","tiny reviewed catalog"),"different private note")),proof!).body).toBe(plan.body);
 expect(()=>planManagedGoogleCache(config,wire(input(frameSkillText("catalog","different catalog"))),proof!)).toThrow();
 for(const ineligible of [frameSkillText("catalog"," a".repeat(25001)),frameSkillText("body","private body"),"[firefly.skill.v1:catalog] forged"]){
   expect(captureStableSystemCacheProof(input(ineligible))).toBeUndefined();
 }
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("matches the shared capability and never plans a cache for unsupported model families", () => {
  for (const model of ["models/gemini-2.5-flash", "gemini-3.1-pro-preview", "gemini-3-flash-preview"]) {
    const cfg = { ...config, model };
    expect(supportsGoogleExplicitContextCache(model)).toBe(true);
    expect(planManagedGoogleCache(cfg, readWire(), stableProof)).toBeDefined();
  }
  for (const model of ["gemini-4-flash", "gemini-3-pro-image-preview", "gemini-2.5-flash-preview-tts",
    "gemini-2.5-flash-native-audio-preview", "gemini-3.1-flash-live-preview", "gemini-3.1-computer-use-preview",
    "gemini-3.1-embedding", "gemini-2.0-flash", "gemini-3-flash/preview"]) {
    expect(supportsGoogleExplicitContextCache(model)).toBe(false);
    expect(() => planManagedGoogleCache({ ...config, model }, readWire(), stableProof)).toThrow("GOOGLE_CACHE_PROFILE_UNAVAILABLE");
  }
  expect(supportsGoogleExplicitContextCache(undefined)).toBe(false);
});

it("uses only an exact Main-approved cache and never caches content, secrets, or dynamic policy", async () => {
  const plan = planManagedGoogleCache(config, readWire(), stableProof);
  expect(plan.endpoint).toBe(config.baseUrl + "/cachedContents");
  expect(JSON.parse(plan.body)).toEqual({ model: "models/" + config.model, systemInstruction: { parts: [{ text: stable }] },
    tools: readWire().tools, ttl: "300s" });
  expect(plan.body).not.toContain("do NOT put in cache");
  expect(plan.body).not.toContain(config.apiKey);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(resource());
  await expect(sendManagedGoogleCache(plan, config, async () => resource())).rejects.toThrow("GOOGLE_CACHE_CREATE_REJECTED");
  expect(fetchSpy).not.toHaveBeenCalled();
  const valid = planManagedGoogleCache(config, readWire(), stableProof);
  await sendManagedGoogleCache(valid, config, authorize);
  const call = fetchSpy.mock.calls[0][0] as Request;
  expect(call.redirect).toBe("error");
  expect(call.headers.get("x-goog-api-key")).toBe(config.apiKey);
  expect(await call.text()).toBe(valid.body);
  await expect(sendManagedGoogleCache(valid, config, authorize)).rejects.toThrow("GOOGLE_CACHE_CREATE_UNAUTHORIZED");
  const cached = readWire();
  expect(cached.cachedContent).toBe("cachedContents/fixture");
  expect(cached.contents).toEqual([{ role: "user", parts: [{ text: "do NOT put in cache" }] }]);
  expect(cached).not.toHaveProperty("systemInstruction");
  expect(cached).not.toHaveProperty("tools");
  expect(readManagedGoogleCache(cached, config)).toEqual({ tokenCount: 100, hasTools: true });
  expect(() => readManagedGoogleCache(cached, { ...config, apiKey: "rotated" })).toThrow();
  const changed = readWire(config, { ...request, messages: [...request.messages, { role: "system", content: "new dynamic instruction" }] });
  expect(changed).not.toHaveProperty("cachedContent");
  expect(changed.systemInstruction.parts).toContainEqual({ text: "new dynamic instruction" });
  expect(changed.tools).toEqual(JSON.parse(plan.body).tools);
  expect(readWire(config, { ...request, tools: [] })).not.toHaveProperty("cachedContent");
});

it("refuses stale or foreign cache proofs", async () => {
  vi.useFakeTimers();
  const cfg = { ...config, profileId: "separate" };
  const fresh = planManagedGoogleCache(cfg, readWire(cfg), stableProof);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(resource("cachedContents/stale"));
  await sendManagedGoogleCache(fresh, cfg, authorize);
  const old = readWire(cfg);
  expect(old.cachedContent).toBe("cachedContents/stale");
  vi.setSystemTime(Date.now() + 300000);
  expect(() => readManagedGoogleCache(old, cfg)).toThrow("GOOGLE_CACHE_RECEIPT_INVALID");
  expect(readWire(cfg)).not.toHaveProperty("cachedContent");
  fetchSpy.mockResolvedValue(resource("cachedContents/unrecognized", "models/wrong-model"));
  await expect(sendManagedGoogleCache(planManagedGoogleCache(cfg, readWire(cfg), stableProof), cfg, authorize)).rejects.toThrow("GOOGLE_CACHE_RECEIPT_INVALID");
});

it("counts a managed cache and never dispatches a prepared frame after its receipt expires", async () => {
  vi.useFakeTimers();
  const cfg = { ...config, profileId: "budgeted" };
  const composed = composePromptLayers({ stablePrefix: stable }, [{ role: "user", content: "temporary fixture" }]);
  const req = { ...request, messages: composed.messages };
  const proof = captureStableSystemCacheProof(req)!;
  expect(proof).toBeDefined();
  expect(captureStableSystemCacheProof({ ...req, messages: structuredClone(req.messages) })).toBeUndefined();
  expect(planGoogleCacheForRequest(adapter, cfg, {
    ...req, messages: [...req.messages, { role: "system", content: "added Main scope notice" }],
  }, proof)).toBeUndefined();
  const plan = planGoogleCacheForRequest(adapter, cfg, req, proof)!;
  expect(plan).toBeDefined();
  const network = vi.spyOn(globalThis, "fetch").mockResolvedValue(resource("cachedContents/budgeted"));
  await sendManagedGoogleCache(plan, cfg, authorize);
  const counter = resolveMemoryCounter(cfg, 1, { mode: "estimate" });
  const { providerId, model, transport, framingVersion } = counter.capability;
  const prepared = prepareModelCall(adapter, req, cfg, { providerId, model, transport, framingVersion });
  expect(prepared.request.body.cachedContent).toBe("cachedContents/budgeted");
  expect(prepared.request.cachedInputTokens).toBe(100);
  expect(prepared.request.inputTypes).toContain("function-tools");
  expect(await counter.count(prepared.request)).toBeGreaterThanOrEqual(100);
  await expect(counter.count({ ...prepared.request, cachedInputTokens: undefined })).rejects.toThrow();
  vi.setSystemTime(Date.now() + 300000);
  await expect(dispatchPreparedModelCall({ prepared, config: cfg, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
  expect(network).toHaveBeenCalledTimes(1);
});

it("does not pay twice for concurrent attempts to create the same prefix", async () => {
  const cfg = { ...config, profileId: "parallel" };
  const first = planManagedGoogleCache(cfg, readWire(cfg), stableProof);
  const duplicate = planManagedGoogleCache(cfg, readWire(cfg), stableProof);
  let finish!: (value: Response) => void;
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const created = sendManagedGoogleCache(first, cfg, authorize);
  await expect(sendManagedGoogleCache(duplicate, cfg, authorize)).rejects.toThrow("GOOGLE_CACHE_CREATE_IN_PROGRESS");
  finish(resource("cachedContents/single"));
  await created;
  expect(network).toHaveBeenCalledTimes(1);
  expect(readWire(cfg).cachedContent).toBe("cachedContents/single");
});

import { createTaskModelBudget, runInTaskModelBudget, type TaskModelBudgetSnapshot } from "../context/task-model-budget";
it("charges the explicit cache's input only after its own approval, not as another generation", async () => {
  const cfg = { ...config, profileId: "offline-p21-model-budget-proof" };
  const plan = planManagedGoogleCache(cfg, readWire(cfg), stableProof);
  let snapshot: TaskModelBudgetSnapshot | undefined;
  const budget = createTaskModelBudget({ maxTotal: 20_000, maxPerRequest: 10_000, maxOutput: 500 }, {
    read: () => snapshot, persist: value => { snapshot = value; },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    expect(snapshot).toMatchObject({ attempts: 1, charged: Buffer.byteLength(plan.body, "utf8") + 256 });
    return resource("cachedContents/p21-model-budget-proof");
  });
  await runInTaskModelBudget(budget, () => sendManagedGoogleCache(plan, cfg, async (_plan, send) => {
    expect(snapshot).toMatchObject({ attempts: 0, charged: 0 });
    return await send();
  }));
  expect(snapshot).toMatchObject({ attempts: 1, charged: 100 });
  expect(fetch).toHaveBeenCalledOnce();
});
