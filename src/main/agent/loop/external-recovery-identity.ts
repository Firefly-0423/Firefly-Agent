import {createHash} from "node:crypto";
import type {PersistedToolCall} from "./run-store";
import {toolCallFingerprint} from "./types";
import {CALL} from "../../tooling/registry/disclosure-catalog";
export const digestInvocation = (canonical:string) => "sha256:"+createHash("sha256").update(canonical).digest("hex");
// This record comes from dispatch before execution, never from the assistant's gateway args.
export function recoveredExternalIdentity(record?:Pick<PersistedToolCall,"toolName"|"externalTargetFingerprint">){
 const name=record?.toolName && record.toolName!==CALL ? record.toolName : undefined;
 const digest=record?.externalTargetFingerprint;
 if(name && typeof digest==="string" && /^sha256:[a-f0-9]{64}$/.test(digest))return {toolName:name,fingerprint:digest};
 return {toolName:name??CALL,fingerprint:digestInvocation(toolCallFingerprint(name??CALL,{})),argumentsUnavailable:true as const};
}
