import type { ResolvedGitExecutable } from "../../platform/git/git-executable";
import { inspectGitWriteWorkspace, preflightGitDirectoryPair, type GitDirectoryPairVerdict } from "../../platform/git/task-write-leases";
import { getSessionKind, getWorkspaceBinding } from "./chats-store";

type WorktreeSelection = Readonly<{ sessionId: string; expectedBoundAt: number; relativeDirectories: readonly string[] }>;
type BoundWorktree = Readonly<{ mode: "work" | "code"; root: string; boundAt: number }>;
type BlockedReason = Exclude<GitDirectoryPairVerdict, "disjoint"> | "selection_required" | "session_not_bound" | "binding_changed" | "cancelled";
type ReceiptPolicy = Readonly<{ writeGranted: false; parallelWritesEnabled: false }>;
export type WorktreePreflightReceipt = ReceiptPolicy & (
  Readonly<{ status: "disjoint" }> | Readonly<{ status: "blocked"; reason: BlockedReason }>
);

const policy = { writeGranted: false, parallelWritesEnabled: false } as const;
const blocked = (reason: BlockedReason): WorktreePreflightReceipt => Object.freeze({ status: "blocked", reason, ...policy });

function explicitSelection(selection?: WorktreeSelection): selection is WorktreeSelection {
  return Boolean(selection && typeof selection.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(selection.sessionId)
    && Number.isSafeInteger(selection.expectedBoundAt) && selection.expectedBoundAt >= 0
    && Array.isArray(selection.relativeDirectories) && selection.relativeDirectories.length > 0 && selection.relativeDirectories.length <= 16
    && Array.from(selection.relativeDirectories).every(item => typeof item === "string" && item.trim() !== "" && item.length <= 1024));
}
function boundWorktree(sessionId: string): BoundWorktree | undefined {
  try {
    const kind = getSessionKind(sessionId);
    if (!kind || kind.temporary || (kind.mode !== "work" && kind.mode !== "code")) return undefined;
    const binding = getWorkspaceBinding(sessionId);
    if (!binding || !binding.workspaceRoot || !Number.isSafeInteger(binding.boundAt) || binding.boundAt < 0) return undefined;
    return { mode: kind.mode, root: binding.workspaceRoot, boundAt: binding.boundAt };
  } catch { return undefined; }
}
function current(sessionId: string, original: BoundWorktree): boolean {
  const binding = boundWorktree(sessionId);
  return binding?.root === original.root && binding.boundAt === original.boundAt && binding.mode === original.mode;
}

/** Reads two selected, existing Main bindings. No IPC, model tool, write-scope minting, or scheduler hook. */
export async function preflightBoundWorktrees(
  selections: readonly [WorktreeSelection, WorktreeSelection], executable: ResolvedGitExecutable | null, signal?: AbortSignal,
): Promise<WorktreePreflightReceipt> {
  if (signal?.aborted) return blocked("cancelled");
  if (!Array.isArray(selections) || selections.length !== 2) return blocked("selection_required");
  const [left, right] = selections;
  if (!explicitSelection(left) || !explicitSelection(right) || left.sessionId === right.sessionId) return blocked("selection_required");
  const leftId = left.sessionId, rightId = right.sessionId;
  const a = boundWorktree(leftId), b = boundWorktree(rightId);
  if (!a || !b) return blocked("session_not_bound");
  if (a.boundAt !== left.expectedBoundAt || b.boundAt !== right.expectedBoundAt) return blocked("binding_changed");
  const firstDirectories = [...left.relativeDirectories], secondDirectories = [...right.relativeDirectories];
  if (!executable) return blocked("worktree_unverified");
  // Settle both owned probes before returning. Any exception remains a fixed status.
  const [first, second] = await Promise.allSettled([
    inspectGitWriteWorkspace(a.root, executable, signal, { localPathsOnly: true }),
    inspectGitWriteWorkspace(b.root, executable, signal, { localPathsOnly: true }),
  ]);
  if (signal?.aborted) return blocked("cancelled");
  if (!current(leftId, a) || !current(rightId, b)) return blocked("binding_changed");
  if (first.status !== "fulfilled" || second.status !== "fulfilled") return blocked("worktree_unverified");
  const verdict = preflightGitDirectoryPair(
    { workspace: first.value, relativeDirectories: firstDirectories },
    { workspace: second.value, relativeDirectories: secondDirectories },
  );
  return verdict === "disjoint" ? Object.freeze({ status: "disjoint", ...policy }) : blocked(verdict);
}
