import type { ArtifactTextPage } from "./artifact-range";

export type ToolOutputOutcome = "unknown" | "failure" | "success";
export type ToolOutputRef = {
  createdAt: number; truncatedForModel: boolean; codePoints: number; bytes: number;
  artifactRef?: string;
  toolName: string; toolCallId: string; runId: string; resultRef: string; recordId: string;
};
export type PutToolOutputInput = {
  truncatedForModel: boolean; output: string; outcome: ToolOutputOutcome; toolName: string;
  toolCallId: string; runId: string; ownerSessionId?: string; conversationId: string; artifactPaging?: boolean;
  /** Trusted dispatch receipt: user may inspect, but old source authority cannot be used for model paging. */
  requiresSourceLease?:boolean;
};
export type ReadToolOutputInput = { length: number; offset: number; resultRef: string; ownerSessionId?: string; conversationId: string; forModel?: boolean; denyScopedRetrieval?:boolean };
export type ReadToolOutputResult = { sourceBudgetClass?: "unverified"|"other"; resultRef: string; totalCodePoints: number; offset: number; content: string };
export type FindToolOutputInput = { query: string; resultRef: string; ownerSessionId?: string; conversationId: string; forModel?: boolean; denyScopedRetrieval?:boolean };
export type FindToolOutputMatch = { preview: string; offset: number };
export type FindToolOutputResult = { sourceBudgetClass?: "unverified"|"other"; matches: FindToolOutputMatch[]; totalCodePoints: number; resultRef: string };
export type ReadArtifactInput = { artifactRef: string; byteOffset: number; length: number; ownerSessionId?: string; conversationId: string; denyScopedRetrieval?:boolean };
export type ReadArtifactResult = ArtifactTextPage & { sourceBudgetClass?: "unverified"|"other"; artifactRef: string };
export type ToolOutputStore = {
  /** Host-issued, model-specific results. Original conversation ownership and volatile storage are retained. */
  readonly modelSectionRunId?: string;
  forNextModel?(): ToolOutputStore;
  readArtifact?(input: ReadArtifactInput): Promise<ReadArtifactResult | null>;
  findArtifactRef?(input: Pick<ReadToolOutputInput, "resultRef" | "conversationId" | "ownerSessionId" | "denyScopedRetrieval">): Promise<string | null>;
  deleteConversation(conversationId: string): Promise<void>;
  find(input: FindToolOutputInput): Promise<FindToolOutputResult | null>;
  read(input: ReadToolOutputInput): Promise<ReadToolOutputResult | null>;
  put(input: PutToolOutputInput): Promise<ToolOutputRef>;
};
