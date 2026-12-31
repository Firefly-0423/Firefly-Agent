import type { DelegationScope } from "../loop/run-ports";
export type { DelegationScope };
import type { TaskWriteEvidence, ModelExecutionEvent } from "../../../shared/agent-execution-evidence";
import type { RunExecutionCoordinator } from "../../tooling/execution/execution-coordinator";
import type { ModelExecutionRecorder } from "../loop/model-execution-evidence";

import type { TaskSessionStatus } from "../../../shared/task-session";
import type { AgentLoopInput } from "../loop/types";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { VendorConfig } from "../../model/providers/types";
import type { RunCapabilities } from "./run-capabilities";
import type { ToolOutputStore } from "../loop/tool-output/tool-output-store";

export interface ChildSessionResult {
  taskId: string;
  status: TaskSessionStatus;
  text: string;
  writes?: TaskWriteEvidence[];
  executionEvents?: ModelExecutionEvent[];
  error?: { code: string; message: string };
}


interface ParentRunContext {
  parentConversationId: string;
  parentRunId: string;
  mode: "work" | "code";
  systemPrompt: string;
  vendorConfig: VendorConfig;
  tools: ToolDefinition[];
}

interface ParentAccessContext {
  /** Host-provided child policy routes use the same governance engine and cannot raise the parent's ceiling. */
  liveChild?: {
    workspace: import("../../tooling/registry/tool-context").WorkspaceRunAuthority;
    knowsModel(id:string): boolean;
    parentLevel?:()=>import("../../../shared/side-session-controls").SideFileAccessLevel;
    resolveModel?(id:string): {vendorConfig:VendorConfig;contextWindowTokens?:number};
    check: (level: import("../../../shared/side-session-controls").SideFileAccessLevel, ...args: Parameters<NonNullable<AgentLoopInput["checkPermission"]>>) => ReturnType<NonNullable<AgentLoopInput["checkPermission"]>>;
    revalidate: (level: import("../../../shared/side-session-controls").SideFileAccessLevel,...args: Parameters<NonNullable<import("../../tooling/registry/tool-context").ToolContext["revalidateToolPermission"]>>) => boolean;
  };
  capabilities?: RunCapabilities;
  resolvedWorkspaceRoot?: string;
  signal?: AbortSignal;
  checkPermission?: AgentLoopInput["checkPermission"];
  includeInteractiveTools?: boolean;
  permissionMode?: import("./firefly-agent").FireflyRunOptions["permissionMode"];
  fileAccessLevel?: import("../../platform/permission/permission-policy").AgentFileAccessLevel;
  toolOutputStore?: ToolOutputStore;
  revalidateToolPermission?: import("../../tooling/registry/tool-context").ToolContext["revalidateToolPermission"];
  bindChildPermissions?: (context: import("../../tooling/registry/tool-context").ToolContext, tools: readonly ToolDefinition[], alive:()=>boolean, requested?:()=>import("../../../shared/side-session-controls").SideFileAccessLevel|undefined) =>
    Pick<ParentAccessContext,"checkPermission"|"revalidateToolPermission"> & Pick<import("../../tooling/registry/tool-context").ToolContext,"workspaceAuthority"|"delegatedFileRead"|"ownerWorkspaceWriteEligible"> & {guardWorkspaceFileResults?:boolean};
  workReadScopes?: import("../../../shared/chat-types").WorkReadScope[];
}

export interface ChildSessionParent extends ParentRunContext, ParentAccessContext {
  /** 本进程可信协调对象，不来自模型或 IPC。 */
  executionCoordinator?: RunExecutionCoordinator;
  groupId?: string;
  modelExecutionRecorder?: ModelExecutionRecorder;
  /** 仅接受 Main 持有的记忆能力；父会话 ID 本身不授予读取权限。 */
  backgroundMemory?: import("../memory-runtime/background-memory-ingress").BackgroundMemoryHost;
  memoryRun?: import("../memory-runtime/main-memory-runtime").MainMemoryRun;
}
