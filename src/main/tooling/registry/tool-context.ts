import type { ChatMessage } from "../../model/providers";
import { ContextRefRegistry } from "./context-ref-registry";
import type { ConversationMode, WorkReadScope } from "../../../shared/chat-types";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";
import type { WorkspaceRootIdentity } from "../../platform/schedule/schedule-types";
import type { ExecutionScope, LeafPermit, RunExecutionCoordinator } from "../execution/execution-coordinator";
import type { ToolDefinition } from "./tool-registry";

/** Host-owned original cell captured at admission: undefined is legacy, null a denied isolated scope. */
export type WorkspaceRunAuthority = Readonly<{binding:{workspaceRoot:string;boundAt:number;bindingId?:string;displayName:string};observedDirectoryKey:(key:string|undefined)=>boolean;directoryCurrent:()=>boolean}>;

export const contextRefRegistry = new ContextRefRegistry();

/** Exact host-reviewed file tool IDs permitted in strict workspace-auto runs. */
export const STRICT_WORKSPACE_AUTO_TOOL_IDS: ReadonlySet<string> = new Set([
  "read_file",
  "write_file",
  "apply_patch",
]);

/** Main-only policy carrying strict handle-bound workspace containment and live grant checks. */
export interface StrictWorkspacePolicy {
  readonly taskId: string;
  readonly runId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly rootPath: string;
  readonly rootIdentity: WorkspaceRootIdentity;
  readonly policyVersion: string;
  readonly allowedToolIds: ReadonlySet<string>;
  readonly allowReplay: false;
  readonly isGrantActive: () => boolean;
}

/** Test-only run permit injected via scheduler runner deps; production assembly never issues one. */
export interface WorkspaceAutoRunPermit {
  readonly taskId: string;
  readonly runId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly workspaceCanonicalPath: string;
  readonly workspaceRootIdentity: WorkspaceRootIdentity;
  readonly policyVersion: string;
  readonly tools: readonly ToolDefinition[];
  readonly isGrantActive: () => boolean;
}

/** Cooperative accounting for a single real transport's synchronous disclosure checks. A kernel call is not preemptible. */
export const SEARCH_DISCLOSURE_RULE_BYTES=32*1024;
export interface SearchDisclosureBudget { debit(units?:number,bytes?:number):boolean; readonly exhausted:boolean }
export type SearchPolicyState = "allowed"|"invalid"|"unavailable";
/** A single actual returned row. The grant, absolute paths and policy are never wire data. */
export interface SearchHitExcerpt {
 readonly row: Readonly<{path:string;line:number;preview:string}>;
 readonly witnessPaths: readonly string[];
 readonly policy: (budget?:SearchDisclosureBudget)=>SearchPolicyState;
}
/** Host scope for one actual read. A file-only grant never acquires a directory root. */
export interface WorkspaceReadAuthority {
  readonly root:string|undefined;
  readonly current:(budget?:SearchDisclosureBudget)=>boolean;
  readonly policyCurrent:(budget?:SearchDisclosureBudget)=>SearchPolicyState;
}
export interface LocalRetrievalAccess {
  /** Metadata only: actual whole read_file producer completion, never an access grant. */
  recordHistoricalFileRead?(file:string,output:string):void;
  captureWorkspaceReadAuthority?(id:string):WorkspaceReadAuthority|undefined;
  /** Only the governed host reader supplies this; never taken from a tool result string. */
  recordReadObservation?(observedAt: number, policyCurrent: (budget?:SearchDisclosureBudget) => SearchPolicyState, excerpt?: SearchHitExcerpt, fullRuleBytes?:number, ordinary?:WorkspaceReadAuthority, projection?:"mixed-excerpt"): void;
  current(id:string):boolean;
  workspaceRoot(id:string):string|undefined;
  assertCandidate(id:string,file:string):boolean;
  listDocuments(id:string):readonly import("../../../shared/chat-types").PendingChatAttachment[];
  document(id:string,file:string):import("../../../shared/chat-types").PendingChatAttachment|undefined;
  queryDocuments(query:string,max:number):Promise<string>;
}
// 权限与工作目录由 Main 提供，不能从模型参数恢复。
type RetrievalScope={partition:object;issueWorkspaceRead?:(id:string)=>WorkspaceReadAuthority|undefined;observeHistoricalCandidate?:(id:string,file:string)=>{allowed:boolean;ordinary:boolean;stillOrdinary?:()=>boolean};
 selectSearchView?:(id:string)=>LocalRetrievalAccess|undefined;withdrawnPath?:(file:string)=>boolean;
 calls?:Map<string,{id:string;args:WeakRef<Record<string,unknown>>;view:LocalRetrievalAccess}>;
};
const retrievalCacheScopes=new WeakMap<LocalRetrievalAccess,RetrievalScope>();
function retrievalScope(access:LocalRetrievalAccess):RetrievalScope{
 let scope=retrievalCacheScopes.get(access);
 if(!scope){scope={partition:Object.freeze({})};retrievalCacheScopes.set(access,scope);}
 return scope;
}
/** An opaque cache partition, never a reader or a proof of current access. */
export function localRetrievalCacheScope(access:LocalRetrievalAccess):object{return retrievalScope(access).partition;}
/** Main runtime's original lease only. No structural callback, persisted body
 * or observed overlay may act as its issuer. This stores no permission result. */
export function installWorkspaceReadIssuer(access:LocalRetrievalAccess,issue:NonNullable<RetrievalScope["issueWorkspaceRead"]>):void{
 const scope=retrievalScope(access);
 if(!scope.issueWorkspaceRead)scope.issueWorkspaceRead=issue;
}
export function captureIssuedWorkspaceReadAuthority(access:LocalRetrievalAccess,id:string):WorkspaceReadAuthority|undefined{
 return retrievalCacheScopes.get(access)?.issueWorkspaceRead?.(id);
}
/** Historical read classification reuses the exact original candidate check.
 * Only the private Main lease has this issuer; overlays never inherit it. */
export function installHistoricalReadObserver(access:LocalRetrievalAccess,observe:NonNullable<RetrievalScope["observeHistoricalCandidate"]>):void{
 const scope=retrievalScope(access);if(!scope.observeHistoricalCandidate)scope.observeHistoricalCandidate=observe;
}
export function observeIssuedHistoricalCandidate(access:LocalRetrievalAccess,id:string,file:string):{allowed:boolean;ordinary:boolean;stillOrdinary?:()=>boolean}|undefined{
 return retrievalCacheScopes.get(access)?.observeHistoricalCandidate?.(id,file);
}
/** Bind one actual parsed call to the original lease or its narrower view.
 * Runtime permission callbacks have the original run context and the same args identity. */
export function installRetrievalSearchView(owner:LocalRetrievalAccess,select:NonNullable<RetrievalScope["selectSearchView"]>):void {
 const scope=retrievalScope(owner);if(!scope.selectSearchView)scope.selectSearchView=select;
}
export function createNarrowedRetrievalSearchView(owner:LocalRetrievalAccess,view:LocalRetrievalAccess,withdrawnPath:(file:string)=>boolean):LocalRetrievalAccess {
 retrievalCacheScopes.set(view,{partition:localRetrievalCacheScope(owner),withdrawnPath});return view;
}
export function beginLocalRetrievalCall(owner:LocalRetrievalAccess,id:string,callId:string,args:Record<string,unknown>):LocalRetrievalAccess|undefined {
 const scope=retrievalCacheScopes.get(owner);
 if(!scope?.selectSearchView)return owner;
 const calls=scope.calls??=new Map();
 // The same logical invocation never acquires a newer view, even after revocation.
 if(calls.has(callId))return owner;
 if(!callId||calls.size>=2048)return undefined;
 const view=scope.selectSearchView(id)??owner;
 calls.set(callId,{id,args:new WeakRef(args),view});return view;
}
export function retrievalSearchView(owner:LocalRetrievalAccess,id:string,args:Record<string,unknown>):LocalRetrievalAccess {
 const calls=retrievalCacheScopes.get(owner)?.calls;
 if(calls)for(const call of calls.values())if(call.id===id&&call.args.deref()===args)return call.view;
 return owner;
}
export function isWithdrawnSearchPath(view:LocalRetrievalAccess,file:string):boolean {
 return retrievalCacheScopes.get(view)?.withdrawnPath?.(file)===true;
}
export function observeLocalRetrievalAccess(owner:LocalRetrievalAccess,overlay:Partial<LocalRetrievalAccess>):LocalRetrievalAccess {
 const observed=Object.freeze({...owner,...overlay});
 // Reuse only the existing coordinate cache partition, never the issuer.
 retrievalCacheScopes.set(observed,{partition:localRetrievalCacheScope(owner)});
 return observed;
}

export interface ToolContext {
  localRetrieval?: LocalRetrievalAccess;
  recommendedPluginTools?: (recommendedPluginIds: readonly string[]) => readonly { pluginId:string; toolId:string; disclosure:'direct'|'load_schema' }[];
  userQuery: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
  conversationId?: string;
  ownerSessionId?: string;
  runId?: string;
  toolCallId?: string;
  caller?: "firefly" | { partnerId: string; partnerName: string };
  mode?: ConversationMode;
  /** Main-owned ordinary foreground query admission. Never model supplied. */
  foregroundPublicQuery?: boolean;
  resolvedWorkspaceRoot?: string;
  workspaceAuthority?: WorkspaceRunAuthority|null;
  contextRefs?: ContextRefRegistry;
  allowedSkillIds?: ReadonlySet<string>;
  workReadScopes?: readonly WorkReadScope[];
  fileAccessLevel?: AgentFileAccessLevel;
  permissionMode?: "normal" | "allow_all";
  authorizedToolCall?: { args: Record<string, unknown>; approvalRequired: boolean; toolId: string; governedAutoAllow?: boolean; governedVerifiedCwd?: string };
  revalidateToolPermission?: (toolId: string, args: Record<string, unknown>, approvalRequired: boolean, governedAutoAllow?: boolean) => boolean;
  strictWorkspacePolicy?: StrictWorkspacePolicy;
  /** Current approved, exact write_file invocation; returns the narrower fixed native root or throws. */
  codeWritePilot?: (file: string, call: ToolContext) => string;
  /** Latched inbound prompt-injection taint from untrusted tool outputs in the current run. */
  inboundTaint?: { tainted: boolean; severity: "none" | "low" | "high"; signals: string[] };
  execution?: { scope: ExecutionScope; permit?: LeafPermit; coordinator: RunExecutionCoordinator };
}

const invocationScopes = new WeakMap<ToolContext, object>();

export function getToolRunScope(runContext: ToolContext): object {
  const existing = invocationScopes.get(runContext);
  if (existing) return existing;
  const identity = Object.freeze({});
  invocationScopes.set(runContext, identity);
  return identity;
}

export function createToolInvocationContext(
  runContext: ToolContext,
  callContext: Pick<ToolContext, "execution" | "authorizedToolCall" | "toolCallId" | "recommendedPluginTools">,
): ToolContext {
  const combined = { ...runContext, ...callContext };
  invocationScopes.set(combined, getToolRunScope(runContext));
  return combined;
}

export function extractLastUserQuery(history: ChatMessage[]): string {
  let cursor = history.length;
  while (cursor > 0) {
    const entry = history[--cursor];
    if (entry.role !== "user") continue;
    const body: unknown = entry.content;
    if (typeof body === "string") return body;
    if (!Array.isArray(body)) return "";
    return (body as Array<{ type?: string; text?: string }>)
      .filter(part => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
      .map(part => part.text as string).join(" ");
  }
  return "";
}
