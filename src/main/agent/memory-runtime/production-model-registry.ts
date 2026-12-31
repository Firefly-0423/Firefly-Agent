import { resolveContextPolicy, validContextTokenTarget } from "../../../shared/context-policy";
import { compactionStrategy } from "../../model/context/compaction-strategy";
import {getCustomEndpointMode,getCustomEndpointPresentation,isLocalModelEndpoint,isLoopbackBaseUrl} from "../../../shared/custom-endpoint-state";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ModelSettings } from "../../model/config/model-settings";
import { readNativeOllamaCapacity, resolveRunContextCapacity, type RunContextCapacity } from "../../model/config/ollama-show";
import { getAdapterForConfig } from "../../model/providers";
import { resolveTransport } from "../../model/providers/transport-detector";
import type { VendorConfig } from "../../model/providers/types";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { DEFAULT_AGENT_LOOP_CONFIG } from "../loop/types";
import { OLLAMA_NATIVE_MIN_CONTEXT } from "../../../shared/api-endpoint";
import { fitLocalContextReserves, MAX_CONTEXT_WINDOW_TOKENS, profileContextWindowTokens } from "../../../shared/context-window";
import type { MainMemoryModelBinding } from "./main-memory-runtime";
import { resolveMemoryCounter } from "./model-counting";
export interface RunCompactTarget {
 mode?: "chat"|"work"|"code";
 runOverrideTokens?: number;
 sessionTargetCompactTokens?: number;
}
interface Options {
 settings():ModelSettings;
 reservedOutputTokens?:number;
 safetyMarginTokens?:number;
}
/** Main owns profile identity/revisions; synchronous binds never probe or write settings. */
export function createProductionModelRegistry(options:Options) {
 const salt=randomBytes(32),records=new Map<string,{fingerprint:string;revision:number}>();let epoch=0,closed=false;
 const denied=():never=>{throw new Error("MEMORY_RUN_PROFILE_DENIED")};
 function read(id:string) {
  if(closed)return denied();
  const settings=options.settings(),matches=settings.modelProfiles?.filter(profile=>profile.id===id)??[];
  if(matches.length!==1)return null;
  const profile=matches[0],config:VendorConfig=vendorConfigFromSettings(profile);
  const window=profileContextWindowTokens(profile,settings);
  const customMode=getCustomEndpointMode(config.provider),keyOptional=customMode!==null&&getCustomEndpointPresentation(customMode).apiKeyOptional;
  if(!config.provider?.trim()||!config.model?.trim()||!config.baseUrl?.trim()||(!keyOptional&&!config.apiKey?.trim())||(window!==undefined&&(!Number.isSafeInteger(window)||window<1)))return denied();
  const profileTargetCompactTokens=validContextTokenTarget(profile.targetCompactWindowTokens);
  const globalTargetCompactTokens=validContextTokenTarget(settings.targetCompactWindowTokens);
  const fingerprint=createHash("sha256").update(salt).update(JSON.stringify({config,window,profileTargetCompactTokens,globalTargetCompactTokens,timeout:settings.chatRequestTimeoutSec,epoch})).digest("hex");
  const previous=records.get(id);let record=previous;
  if(!record||record.fingerprint!==fingerprint){record={fingerprint,revision:(previous?.revision??0)+1};records.set(id,record)}
  return {config,window,profileTargetCompactTokens,globalTargetCompactTokens,revision:record.revision,fingerprint};
 }
 function profile(id:string) {const value=read(id);return value?Object.freeze({id,revision:value.revision}):null}
 /** Configuration-only identity for journal admission/replay; no capacity probe. */
 function extractionDefinition(id:string,expectedRevision?:number) {
  const value=read(id);if(!value)return denied();
  const assertCurrent=()=>{const current=read(id);if(!current||current.fingerprint!==value.fingerprint||current.revision!==value.revision||
    (expectedRevision!==undefined&&current.revision!==expectedRevision))throw Error("MEMORY_RUN_PROFILE_CHANGED")};
  assertCurrent();
  return {definition:{...value.config,configured:true as const,window:value.window??0,timeout:options.settings().chatRequestTimeoutSec??0},assertCurrent};
 }
 function bind(id:string,localRunWindow?:number,nativeCapacity?:RunContextCapacity,target:RunCompactTarget={}):MainMemoryModelBinding {
  const value=read(id);if(!value)return denied();
  const config=Object.freeze(value.config),transport=resolveTransport(config);
  const nativeOllama = config.explicitTransport === "ollama-native";
  if (nativeOllama && !isLoopbackBaseUrl(config.baseUrl)) return denied();
  const local = nativeOllama || isLocalModelEndpoint(config);
  const positive = (units: number | undefined): units is number => units !== undefined && Number.isSafeInteger(units) && units > 0;
  const requested = nativeOllama ? config.ollamaNative?.numCtx : undefined;
  const budgetHint = positive(localRunWindow) ? localRunWindow : undefined;
  const trustworthy = nativeOllama ? (readNativeOllamaCapacity(nativeCapacity, config) ?? requested) : budgetHint;
  if (nativeOllama && !positive(trustworthy)) return denied();
  const knownWindow = positive(trustworthy) ? Math.min(trustworthy, budgetHint ?? Infinity) : undefined;
  const window = local && knownWindow !== undefined
    ? Math.min(value.window ?? Infinity, knownWindow, nativeOllama && positive(requested) ? requested : Infinity, nativeOllama ? MAX_CONTEXT_WINDOW_TOKENS : Infinity)
    : value.window;
  if(window===undefined || (nativeOllama && window < OLLAMA_NATIVE_MIN_CONTEXT))return denied();
  const output=options.reservedOutputTokens??DEFAULT_AGENT_LOOP_CONFIG.reservedOutputTokens;
  const margin=options.safetyMarginTokens??DEFAULT_AGENT_LOOP_CONFIG.safetyMarginTokens;
  const {reservedOutputTokens,safetyMarginTokens}=local&&transport!=="anthropic"&&Number.isSafeInteger(output)&&output>0&&Number.isSafeInteger(margin)&&margin>=0
   ?fitLocalContextReserves(window,output,margin):{reservedOutputTokens:Math.max(output,transport==="anthropic"?32768:0),safetyMarginTokens:margin};
  if(!Number.isSafeInteger(reservedOutputTokens)||reservedOutputTokens<1||!Number.isSafeInteger(safetyMarginTokens)||safetyMarginTokens<0||reservedOutputTokens+safetyMarginTokens>=window)return denied();
  const assertCurrent=()=>{const current=read(id);if(!current||current.fingerprint!==value.fingerprint||current.revision!==value.revision)throw new Error("MEMORY_RUN_PROFILE_CHANGED")};
  const policy=resolveContextPolicy({modelPhysicalWindow:window,reservedOutputTokens,safetyMarginTokens,
   runOverrideTokens:target.runOverrideTokens,sessionTargetCompactTokens:target.sessionTargetCompactTokens,
   profileTargetCompactTokens:value.profileTargetCompactTokens,globalTargetCompactTokens:value.globalTargetCompactTokens});
  const budget=Object.freeze({admissionMode:"bounded" as const,maxContextTokens:policy.hardWindowTokens,reservedOutputTokens,safetyMarginTokens,
   maxSTokens:policy.hardUsableInputTokens,softCompactTriggerTokens:policy.softCompactTriggerTokens,
   minRecentCompleteTurns:compactionStrategy(target.mode).protectedRecentTurns});
  // No verified output-limit contract is inferred from a model name. Exact adapters
  // remain available separately; production defaults to honestly labeled estimates.
  const signContinuation = (scope: readonly string[]) => createHmac("sha256", salt)
    .update(JSON.stringify(["firefly-native-continuation:v1", id, value.fingerprint, value.revision, ...scope])).digest("hex");
  return Object.freeze({signContinuation,profileId:id,revision:value.revision,config,adapter:getAdapterForConfig(config),budget,policy,
   counter:resolveMemoryCounter(config,value.revision,{mode:"estimate",validateCurrent:assertCurrent,...(nativeOllama ? {maxContextTokens:window,reservedOutputTokens} : {})}),assertCurrent});
 }
 /** Background work has no authenticated chat run window. Resolve the Main-owned
  * profile afresh without persisting an allocation; refuse to use a probe across a profile change. */
 async function bindForBackground(id:string,expectedRevision?:number,validateEndpoint?:(baseUrl:string)=>void,target:RunCompactTarget={}):Promise<MainMemoryModelBinding> {
  const value=read(id);if(!value)return denied();
  const assertExpected=(revision:number)=>{
   if(expectedRevision!==undefined&&revision!==expectedRevision)throw Error("MEMORY_RUN_PROFILE_CHANGED");
  };
  assertExpected(value.revision);validateEndpoint?.(value.config.baseUrl);
  if(value.config.explicitTransport!=="ollama-native"&&!isLocalModelEndpoint(value.config))return bind(id,undefined,undefined,target);
  const capacity=await resolveRunContextCapacity({...value.config,contextWindowTokens:value.window});
  const binding=bind(id,capacity.tokens,capacity,target);
  if(binding.revision!==value.revision)throw Error("MEMORY_RUN_PROFILE_CHANGED");
  return binding;
 }
 return Object.freeze({profile,bind,extractionDefinition,bindForExtraction:bindForBackground,
  bindForCompaction:(id:string,target:RunCompactTarget)=>bindForBackground(id,undefined,undefined,target),
  invalidate(){epoch++},close(){closed=true;salt.fill(0);records.clear()}});
}
