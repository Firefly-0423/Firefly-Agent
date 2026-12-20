import type { GitDirectoryWriteScope, GitWriteWorkspace } from "../../platform/git/task-write-leases";
import { isLoopbackBaseUrl, LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";
import type { VendorConfig } from "../../model/providers/types";

export function isCodePilotLocalModel(model: Pick<VendorConfig, "baseUrl" | "explicitTransport" | "apiKey">): boolean {
  if (!isLoopbackBaseUrl(model.baseUrl) || model.explicitTransport !== "openai"
    || (model.apiKey !== "" && model.apiKey !== LOCAL_ENDPOINT_NO_AUTH)) return false;
  const endpoint = new URL(model.baseUrl);
  return (endpoint.protocol === "http:" || endpoint.protocol === "https:") && !endpoint.username && !endpoint.password;
}

/** Created only by the Main desktop owner after an explicit pair selection. Never sent over IPC. */
export type CodeWritePilotRun = Readonly<{
  sessionId: string;
  runId: string;
  root: string;
  directory: string;
  relativeDirectory: string;
  bindingGeneration: number;
  workspace: GitWriteWorkspace;
  scope: GitDirectoryWriteScope;
  signal: AbortSignal;
  isCurrent(): boolean;
}>;
