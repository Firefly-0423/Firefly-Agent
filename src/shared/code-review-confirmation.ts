/** Explicit Code review confirmation. Only a saved profile ID, never credentials, addresses, or raw diff, is accepted from the renderer. */
export const CODE_REVIEW_MAX_FILES = 8;
/** The model selects one category, while Main owns every word shown in the finding. */
export const CODE_REVIEW_REASON_TEXT = Object.freeze({
  "boundary-condition": "边界值或空值没处理好时，结果可能不对",
  "error-handling": "这条路径失败时，返回值或清理结果可能不符合预期",
  "state-transition": "这项改动可能让操作进入不该出现的状态",
  "unexpected-result": "变更可能让当前调用得到不同于约定的结果",
  "compatibility": "现有调用或旧数据可能与这个改动不兼容",
  "unresolved-merge-marker": "这行可能留有未解决的合并冲突标记",
} as const);
export type CodeReviewReasonCode = keyof typeof CODE_REVIEW_REASON_TEXT;
export type CodeReviewDiffView = "staged" | "workspace";
export type CodeReviewLocalModel = Readonly<{ preferred?: true; profileId: string; label: string; modelId: string; url: string }>;
export type CodeReviewPreviewInput = Readonly<{ sessionId: string; view: CodeReviewDiffView; paths: readonly string[]; localModelProfileId?: string }>;
export type CodeReviewTicket = Readonly<{ sessionId: string; previewId: string }>;
export type CodeReviewHunkRange = Readonly<{ oldStart: number; oldLines: number; newStart: number; newLines: number }>;
export type CodeReviewFileRange = Readonly<{ path: string; hunks: readonly CodeReviewHunkRange[] }>;
export type CodeReviewCoverage = Readonly<{
  included: readonly CodeReviewFileRange[];
  omitted: readonly Readonly<{ path: string; reason: "binary" | "truncated" }>[];
  partial: boolean;
}>;
export type CodeReviewStatusOnly = Readonly<{
  status: "unavailable" | "forbidden" | "invalid-scope" | "unsupported-worktree" | "unsupported-git" | "busy" | "stale" |
    "cancelled" | "budget" | "empty" | "invalid-reply" | "failed";
}>;
export type CodeReviewPreview = Readonly<{
  status: "preview";
  previewId: string;
  expiresInMs: number;
  scope: Readonly<{ workspaceRoot: string; baseRevision: string; view: CodeReviewDiffView; paths: readonly string[] }>;
  destination: Readonly<{ provider: "offline-fixture"; destinationId: string; modelId: string }> |
    Readonly<{ provider: "local-rules"; destinationId: "this-device"; checkId: "conflict-markers" }> |
    Readonly<{ provider: "local-model"; profileId: string; modelId: string; url: string }>;
  coverage: CodeReviewCoverage;
}>;
export type CodeReviewPreviewResult = CodeReviewPreview | CodeReviewStatusOnly;
export type CodeReviewConfirmResult = CodeReviewStatusOnly | Readonly<{
  status: "reviewed"; coverage: CodeReviewCoverage;
  findings: readonly Readonly<{ path: string; line: number; reasonCode: CodeReviewReasonCode; note: string }>[];
}>;
