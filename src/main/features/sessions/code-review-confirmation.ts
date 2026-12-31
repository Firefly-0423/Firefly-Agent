import { randomUUID } from "node:crypto";
import { CODE_REVIEW_REASON_TEXT, type CodeReviewConfirmResult, type CodeReviewLocalModel, type CodeReviewPreview, type CodeReviewPreviewInput, type CodeReviewPreviewResult, type CodeReviewStatusOnly, type CodeReviewTicket } from "../../../shared/code-review-confirmation";
import { installedStorageContext } from "../../base/storage/storage-context";
import { runWithUsageAttribution } from "../../base/storage/usage-attribution";
import { runInTaskModelBudget, type TaskModelBudget } from "../../model/context/task-model-budget";
import type { GitService } from "../../platform/git/git-service";
import { createLocalIndependentReviewer, createModelIndependentReviewer, createOfflineIndependentReviewer, readLocalCodeReviewBase, type BoundIndependentReviewRun, type OfflineReviewerRequest } from "../../agent/runtime/independent-reviewer-offline";
import { getLocalReviewModels, runLocalReviewModel } from "../../agent/runtime/local-review-model";
import type { SavedModelProfile } from "../../model/config/model-catalog";
import type { SavedModelProfileLease } from "../../model/config/model-settings";

const PREVIEW_MS = 60_000;
type Reviewer = ReturnType<typeof createOfflineIndependentReviewer>;
type Binding = Readonly<{ workspaceRoot: string; boundAt: number }>;
export type LocalCodeReviewRun = Readonly<{ built: BoundIndependentReviewRun; signal: AbortSignal; workspaceCurrent?:()=>boolean; getBudget?: () => TaskModelBudget | undefined; budgetSignal?: AbortSignal }>;
type FixtureRun = LocalCodeReviewRun & Readonly<{ baseRevision: string; budget: TaskModelBudget }>;
type LocalFixture = Readonly<{
  destinationId: string; modelId: string;
  send: (request: OfflineReviewerRequest, signal: AbortSignal) => Promise<unknown>;
}>;
type Operation = {
  id: string; sessionId: string; abort: AbortController; signal: AbortSignal;
  stillCurrent(): boolean;
  ready?: { reviewer: Reviewer; snapshot: Awaited<ReturnType<Reviewer["prepare"]>>; preview: CodeReviewPreview; expiresAt: number; budget?: TaskModelBudget };
  timer?: ReturnType<typeof setTimeout>;
  stopObservingTarget?: () => void;
  targetSignal: AbortSignal;
  profileSignal?: AbortSignal;
  running: boolean;
};
interface Dependencies<Run extends LocalCodeReviewRun> {
  git: Pick<GitService, "diff">;
  currentRun(sessionId: string): Run | undefined;
  binding(sessionId: string): Binding | undefined;
  now?: () => number;
}
type FixtureDeps = Dependencies<FixtureRun> & { currentFixture(): LocalFixture | undefined };
type LocalDeps = Dependencies<LocalCodeReviewRun> & { git: Pick<GitService, "diff" | "localReviewHead" | "localReviewDiff">;
  preferredLocalModelId?: () => string | undefined;
  getLocalModelProfiles?: () => readonly SavedModelProfile[];
  acquireLocalModelLease?: (id: string) => SavedModelProfileLease | undefined };
type Driver = { kind: "fixture"; deps: FixtureDeps } | { kind: "local"; deps: LocalDeps };

function status<T extends CodeReviewStatusOnly["status"]>(value: T): { status: T } { return { status: value }; }
function identifier(value: string): boolean { return /^[\w-]{1,64}$/u.test(value); }

/** Only isolated test Main can supply a model-shaped fixture. */
export function createCodeReviewConfirmation(deps: FixtureDeps) {
  if (installedStorageContext()?.profile.kind !== "test") throw Error("OFFLINE_REVIEW_DISABLED");
  return createReviewConfirmation({ kind: "fixture", deps });
}

/** The default mode is fixed in-process rules; a local model takes a separate explicit selection. */
export function createLocalCodeReviewConfirmation(deps: LocalDeps) {
  return createReviewConfirmation({ kind: "local", deps });
}

function createReviewConfirmation(driver: Driver) {
  const { deps } = driver;
  const now = deps.now ?? (() => performance.now());
  let operation: Operation | undefined;
  let closed = false;
  function release(entry: Operation, abort = false): void {
    if (operation === entry) operation = undefined;
    clearTimeout(entry.timer);
    entry.stopObservingTarget?.();
    if (abort) entry.abort.abort();
  }

  function choices() {
    try { return driver.kind === "local" ? getLocalReviewModels(driver.deps.getLocalModelProfiles?.() ?? [], driver.deps.preferredLocalModelId?.()) : []; }
    catch { return []; }
  }

  return {
    listLocalModels(): readonly CodeReviewLocalModel[] {
      if (closed) return [];
      const preferred = driver.kind === "local" ? driver.deps.preferredLocalModelId?.() : undefined;
      return choices().map(({ profileId, label, modelId, url }) => ({
        profileId, label, modelId, url, ...(profileId === preferred ? { preferred: true as const } : {}),
      }));
    },
    async preview(input: CodeReviewPreviewInput, rendererIsCurrent: () => boolean, targetSignal: AbortSignal): Promise<CodeReviewPreviewResult> {
      if (closed || targetSignal.aborted || !rendererIsCurrent()) return status("stale");
      if (driver.kind === "local" && input.view !== "staged") return status("invalid-scope");
      if (operation) {
        if (operation.stillCurrent() && (operation.running || !operation.ready)) return status("busy");
        release(operation, true);
      }
      const fixtureParent = driver.kind === "fixture" ? driver.deps.currentRun(input.sessionId) : undefined;
      const parent = driver.kind === "fixture" ? fixtureParent : driver.deps.currentRun(input.sessionId);
      const fixture = driver.kind === "fixture" ? driver.deps.currentFixture() : undefined;
      if (driver.kind === "fixture" && (!fixture || !identifier(fixture.destinationId) || !identifier(fixture.modelId))) return status("unavailable");
      if (!parent || parent.signal.aborted || parent.workspaceCurrent?.()===false) return status("stale");
      const { built } = parent;
      const selectedModel = input.localModelProfileId
        ? choices().find(item => item.profileId === input.localModelProfileId) : undefined;
      if (input.localModelProfileId && !selectedModel) return status("unavailable");
      const budget = selectedModel ? parent.getBudget?.() : fixtureParent?.budget;
      const budgetSignal = selectedModel ? parent.budgetSignal : undefined;
      if (selectedModel && (!budget || !budgetSignal || budgetSignal.aborted)) return status("budget");
      const pinnedModel = selectedModel ? JSON.stringify(selectedModel) : undefined;
      const fixtureBase = fixtureParent?.baseRevision;
      const parentBinding = built.boundRunWorkspace;
      const { runId, conversationId } = built.options;
      if (!parentBinding || !runId || conversationId !== input.sessionId || built.options.conversationMode !== "code") return status("invalid-scope");
      const { workspaceRoot, boundAt } = parentBinding;
      const destination: CodeReviewPreview["destination"] = Object.freeze(fixture
        ? { provider: "offline-fixture", destinationId: fixture.destinationId, modelId: fixture.modelId }
        : selectedModel ? { provider: "local-model", profileId: selectedModel.profileId, modelId: selectedModel.modelId, url: selectedModel.url }
          : { provider: "local-rules", destinationId: "this-device", checkId: "conflict-markers" });
      const profileLease = selectedModel && driver.kind === "local" ? driver.deps.acquireLocalModelLease?.(selectedModel.profileId) : undefined;
      if (selectedModel && (!profileLease || profileLease.signal.aborted)) {
        profileLease?.release();
        return status("stale");
      }
      const profileSignal = profileLease?.signal;
      const abort = new AbortController();
      const entry: Operation = { id: randomUUID(), sessionId: input.sessionId, abort,
        signal: AbortSignal.any([abort.signal, parent.signal, targetSignal, ...(budgetSignal ? [budgetSignal] : []), ...(profileSignal ? [profileSignal] : [])]),
        targetSignal, profileSignal, running: false,
        stillCurrent() {
          if (operation !== entry || closed || entry.signal.aborted || !rendererIsCurrent() || parent.workspaceCurrent?.()===false) return false;
          const live = deps.currentRun(input.sessionId), binding = deps.binding(input.sessionId);
          if (live !== parent || live.built.options.runId !== runId ||
            binding?.workspaceRoot !== workspaceRoot || binding.boundAt !== boundAt) return false;
          if (driver.kind === "local") return !selectedModel || (live.getBudget?.() === budget &&
            JSON.stringify(choices().find(model => model.profileId === selectedModel.profileId)) === pinnedModel);
          const liveFixtureRun = driver.deps.currentRun(input.sessionId), target = driver.deps.currentFixture();
          return liveFixtureRun === fixtureParent && liveFixtureRun?.baseRevision === fixtureBase && liveFixtureRun?.budget === budget &&
            target?.destinationId === fixture?.destinationId && target?.modelId === fixture?.modelId && target?.send === fixture?.send;
        },
      };
      operation = entry;
      const onTargetLeft = () => release(entry, true);
      targetSignal.addEventListener("abort", onTargetLeft, { once: true });
      parent.signal.addEventListener("abort", onTargetLeft, { once: true });
      budgetSignal?.addEventListener("abort", onTargetLeft, { once: true });
      profileSignal?.addEventListener("abort", onTargetLeft, { once: true });
      entry.stopObservingTarget = () => {
        targetSignal.removeEventListener("abort", onTargetLeft);
        parent.signal.removeEventListener("abort", onTargetLeft);
        budgetSignal?.removeEventListener("abort", onTargetLeft);
        profileSignal?.removeEventListener("abort", onTargetLeft);
        profileLease?.release();
      };
      const readBase = async () => {
        if (!entry.stillCurrent()) throw Error("OFFLINE_REVIEW_STALE");
        return driver.kind === "local" ? readLocalCodeReviewBase(driver.deps.git, workspaceRoot, input.sessionId, entry.signal) : fixtureBase;
      };
      try {
        const baseRevision = await readBase();
        if (!entry.stillCurrent()) throw Error("OFFLINE_REVIEW_STALE");
        if (!baseRevision) throw Error("OFFLINE_REVIEW_SCOPE");
        const scope = Object.freeze({ workspaceRoot, baseRevision, view: input.view, paths: Object.freeze([...input.paths]) });
        const grant = Object.freeze({ workspaceRoot, boundAt, conversationId, runId, baseRevision,
          staged: scope.view === "staged", files: scope.paths });
        const common = {
          git: deps.git,
          binding: (id: string) => id === input.sessionId && entry.stillCurrent() ? deps.binding(id) : undefined,
          approval: (id: string, candidateRun: string) => id === input.sessionId && candidateRun === runId && entry.stillCurrent() ? grant : undefined,
        };
        const reviewer = fixture ? createOfflineIndependentReviewer({
          ...common,
          sendFixture: (request, signal) => {
            if (!entry.running || !entry.stillCurrent()) throw Error("OFFLINE_REVIEW_STALE");
            return fixture.send(request, signal);
          },
        }) : driver.kind === "local" ? selectedModel ? createModelIndependentReviewer({
          ...common, git: driver.deps.git, readBase, runModel: (input, signal, assertSnapshot) =>
            runLocalReviewModel(input, selectedModel, signal, () => {
              if (!entry.running || !entry.stillCurrent()) throw Error("OFFLINE_REVIEW_STALE");
              assertSnapshot();
            }),
        }) : createLocalIndependentReviewer({ ...common, git: driver.deps.git, readBase }) : undefined;
        if (!reviewer) throw Error("OFFLINE_REVIEW_DISABLED");
        const prepare = () => reviewer.prepare(built, entry.signal);
        const snapshot = await (budget ? runInTaskModelBudget(budget, prepare) : prepare());
        if (!entry.stillCurrent()) {
          release(entry, true);
          return status("stale");
        }
        const preview: CodeReviewPreview = Object.freeze({ status: "preview", previewId: entry.id, expiresInMs: PREVIEW_MS, scope, destination,
          coverage: Object.freeze({ included: snapshot.fileRanges, omitted: snapshot.coverage.omitted, partial: snapshot.coverage.partial }) });
        entry.ready = { reviewer, snapshot, preview, expiresAt: now() + PREVIEW_MS, budget };
        entry.timer = setTimeout(() => release(entry, true), PREVIEW_MS);
        entry.timer.unref();
        return preview;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const failed = !entry.stillCurrent() || message === "OFFLINE_REVIEW_STALE" ? status("stale") :
          message === "LOCAL_REVIEW_UNSUPPORTED_WORKTREE" ? status("unsupported-worktree") :
            message === "LOCAL_REVIEW_GIT_UNSUPPORTED" ? status("unsupported-git") :
              message === "OFFLINE_REVIEW_SCOPE" ? status("invalid-scope") : status("failed");
        release(entry, true);
        return failed;
      }
    },
    async confirm(ticket: CodeReviewTicket): Promise<CodeReviewConfirmResult> {
      const entry = operation;
      const ready = entry?.ready;
      if (!entry || !ready || entry.sessionId !== ticket.sessionId || entry.id !== ticket.previewId || entry.running) return status("stale");
      if (now() >= ready.expiresAt || !entry.stillCurrent()) {
        release(entry, true);
        return status("stale");
      }
      entry.running = true;
      clearTimeout(entry.timer);
      try {
        const run = () => ready.reviewer.run(ready.snapshot);
        const budget = ready.budget;
        const result = await (budget
          ? runWithUsageAttribution({ feature: "code", sessionId: entry.sessionId }, () => runInTaskModelBudget(budget, run))
          : run());
        if (entry.targetSignal.aborted || entry.profileSignal?.aborted) return status("stale");
        if (entry.signal.aborted) return status("cancelled");
        if (!entry.stillCurrent()) return status("stale");
        if (result.status !== "reviewed") return status(result.status);
        const findings = result.findings.map(({ path, line, reasonCode }) => ({
          path, line, reasonCode, note: CODE_REVIEW_REASON_TEXT[reasonCode],
        }));
        return { status: "reviewed", coverage: ready.preview.coverage, findings };
      } finally { release(entry); }
    },
    cancel(ticket: CodeReviewTicket): CodeReviewStatusOnly {
      const entry = operation;
      if (!entry || entry.sessionId !== ticket.sessionId || entry.id !== ticket.previewId || !entry.ready) return status("stale");
      if (!entry.stillCurrent() || !entry.running && now() >= entry.ready.expiresAt) {
        release(entry, true);
        return status("stale");
      }
      release(entry, true);
      return status("cancelled");
    },
    dispose(): void {
      closed = true;
      if (operation) release(operation, true);
    },
  };
}
