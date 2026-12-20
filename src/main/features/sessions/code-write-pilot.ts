import fs from "node:fs";
import path from "node:path";
import type { RuntimeProfile } from "../../base/identity/runtime-profile";
import type { CodeWritePilotRun } from "../../agent/runtime/code-write-pilot-run";
import type { CodeWritePilotReason, CodeWritePilotStatus } from "../../../shared/code-write-pilot";
import type { ResolvedGitExecutable } from "../../platform/git/git-executable";
import { inspectGitWriteWorkspace, preflightGitDirectoryPair, prepareGitDirectoryWriteScope,
  type GitWriteWorkspace } from "../../platform/git/task-write-leases";
import { getSessionKind, getWorkspaceBinding, onWorkspaceBindingChanged } from "./chats-store";

export type CodeWritePilotSelection = Readonly<{ sessionId: string; expectedBoundAt: number; relativeDirectory: string }>;
type Binding = Readonly<{ root: string; boundAt: number }>;
type ChosenScope = Readonly<{ sessionId: string; root: string; relativeDirectory: string }>;
type Reason = CodeWritePilotReason;
const off = Object.freeze({ state: "off" } as const);
const blocked = (reason: Reason): CodeWritePilotStatus => ({ state: "blocked", reason });
type Selected = Readonly<{ choice: CodeWritePilotSelection; binding: Binding; workspace: GitWriteWorkspace;
  scope: CodeWritePilotRun["scope"]; directory: string; rootIdentity: string; directoryIdentity: string;
  gitLink: string }>;
type Pair = { token: object; members: readonly [Selected, Selected]; revocation: AbortController; changed: boolean };

function bindingFor(id: string): Binding | undefined {
  try {
    const kind = getSessionKind(id), binding = kind?.mode === "code" && !kind.temporary ? getWorkspaceBinding(id) : undefined;
    if (binding && path.isAbsolute(binding.workspaceRoot) && Number.isSafeInteger(binding.boundAt) && binding.boundAt >= 0)
      return { root: binding.workspaceRoot, boundAt: binding.boundAt };
  } catch { /* The previous binding is unavailable, not an ordinary task fallback. */ }
  return undefined;
}
function matches(id: string, frozen: Binding): boolean {
  const current = bindingFor(id);
  return !!current && current.root === frozen.root && current.boundAt === frozen.boundAt;
}
function samePath(a: string, b: string): boolean {
  return path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
}
function identity(dir: string): string {
  const real = fs.realpathSync.native(dir), meta = fs.lstatSync(real, { bigint: true });
  if (!samePath(dir, real) || !meta.isDirectory() || meta.ino === 0n) throw Error("CODE_WRITE_PILOT_STALE");
  return `${meta.dev}:${meta.ino}`;
}
function readGitLink(root: string): string {
  const metadata = fs.lstatSync(path.join(root, ".git"), { bigint: true });
  if (!metadata.isFile() || metadata.ino === 0n || metadata.nlink !== 1n) throw Error("CODE_WRITE_PILOT_STALE");
  return `${metadata.dev}:${metadata.ino}:${metadata.mtimeNs}:${metadata.size}`;
}
function genuine(selected: Selected): boolean {
  try {
    return matches(selected.choice.sessionId, selected.binding) && identity(selected.binding.root) === selected.rootIdentity
      && identity(selected.directory) === selected.directoryIdentity && readGitLink(selected.binding.root) === selected.gitLink;
  } catch { return false; }
}
const valid = (s?: CodeWritePilotSelection) => !!s && /^[A-Za-z0-9_-]{1,128}$/.test(s.sessionId)
  && Number.isSafeInteger(s.expectedBoundAt) && s.expectedBoundAt >= 0
  && typeof s.relativeDirectory === "string" && s.relativeDirectory.length <= 1024 && s.relativeDirectory.trim() !== ""
  && !s.relativeDirectory.split(/[\\/]/u).some(part => /^\.firefly$/iu.test(part));

/** Product packages cannot activate a development-only pilot with test flags. */
export function getCodeWritePilotIsolationRoot(profile: Pick<RuntimeProfile, "kind" | "isolationRoot">, packaged: boolean): string | undefined {
  return !packaged && profile.kind === "test" ? profile.isolationRoot : undefined;
}

export function createCodeWritePilot(deps: { resolveGit(): Promise<ResolvedGitExecutable | null>;
  canSelect?(sessionId: string): boolean; available?(): boolean; allowWorkspace?(root: string): boolean }) {
  let pair: Pair | undefined, pending = false, disposed = false;
  let changes = 0;
  const open = () => process.platform === "win32" && (deps.available?.() ?? true) && !disposed;
  function invalidate(current: Pair): void {
    current.changed = true;
    current.revocation.abort();
  }
  const invalidateSession = (sessionId: string) => {
    changes++;
    if (pair?.members.some(s => s.choice.sessionId === sessionId)) invalidate(pair);
  };
  const detach = onWorkspaceBindingChanged(invalidateSession);
  return {
    status(sessionId: string): CodeWritePilotStatus {
      const member = pair?.members.find(s => s.choice.sessionId === sessionId);
      if (!pair || !member) return off;
      if (pair.changed || !pair.members.every(genuine)) return blocked("binding_changed");
      return { state: "on", relativeDirectory: member.choice.relativeDirectory };
    },
    async enable(supplied: readonly [CodeWritePilotSelection, CodeWritePilotSelection],
      confirm: (scopes: readonly ChosenScope[]) => Promise<boolean>): Promise<CodeWritePilotStatus> {
      if (!open()) return blocked("unavailable");
      if (pending || pair) return blocked("busy");
      if (supplied.length !== 2 || !valid(supplied[0]) || !valid(supplied[1]) || supplied[0].sessionId === supplied[1].sessionId)
        return blocked("selection_required");
      const choices = supplied.map(item => Object.freeze({ ...item }));
      const snapshots = choices.map(item => bindingFor(item.sessionId));
      if (snapshots.some((binding, i) => !binding || binding.boundAt !== choices[i].expectedBoundAt)) return blocked("binding_changed");
      const [a, b] = snapshots as [Binding, Binding];
      const start = changes;
      const current = () => open() && start === changes && matches(choices[0].sessionId, a) && matches(choices[1].sessionId, b)
        && choices.every(choice => deps.canSelect?.(choice.sessionId) ?? true);
      if (!current()) return blocked("busy");
      pending = true;
      try {
        if ([a, b].some(binding => deps.allowWorkspace?.(binding.root) === false)) return blocked("binding_changed");
        const executable = await deps.resolveGit();
        if (!executable) return blocked("worktree_unverified");
        if (!current()) return blocked("binding_changed");
        const [first, second] = await Promise.allSettled([a.root, b.root].map(root =>
          inspectGitWriteWorkspace(root, executable, undefined, { localPathsOnly: true })));
        if (!current()) return blocked("binding_changed");
        if (first.status !== "fulfilled" || second.status !== "fulfilled") return blocked("worktree_unverified");
        const selected = [first.value, second.value].map((workspace, i) =>
          ({ workspace, relativeDirectories: [choices[i].relativeDirectory] }));
        const verdict = preflightGitDirectoryPair(selected[0], selected[1]);
        if (verdict !== "disjoint") return blocked(verdict);
        // The native root is inside the Git checkout, never the checkout root.
        const capture = ([a, b] as const).map((binding, i) => {
          const directory = path.resolve(selected[i].workspace.root, choices[i].relativeDirectory);
          return { directory, rootIdentity: identity(binding.root), directoryIdentity: identity(directory), gitLink: readGitLink(binding.root) };
        });
        const scopeSummary = Object.freeze(choices.map((choice, i) => Object.freeze({
          sessionId: choice.sessionId, root: snapshots[i]!.root, relativeDirectory: choice.relativeDirectory,
        })));
        if (!await confirm(scopeSummary)) return blocked("not_confirmed");
        if (!current()) return blocked("binding_changed");
        // Re-read the repository topology after the user dialog. A renamed/re-bound
        // worktree is not the worktree whose approved scope is shown on that dialog.
        const refreshed = await Promise.allSettled([a.root, b.root].map(root =>
          inspectGitWriteWorkspace(root, executable, undefined, { localPathsOnly: true })));
        if (!current() || refreshed.some(result => result.status !== "fulfilled")) return blocked("binding_changed");
        const live = refreshed.map((result, i) => ({ workspace: (result as PromiseFulfilledResult<GitWriteWorkspace>).value,
          relativeDirectories: selected[i].relativeDirectories }));
        if (preflightGitDirectoryPair(live[0], live[1]) !== "disjoint") return blocked("binding_changed");
        const members = live.map(({ workspace, relativeDirectories }, i): Selected => ({
          choice: choices[i], binding: snapshots[i]!, workspace, ...capture[i],
          scope: prepareGitDirectoryWriteScope(workspace, relativeDirectories),
        })) as [Selected, Selected];
        if (!members.every(genuine)) return blocked("binding_changed");
        pair = { token: Object.freeze({}), members, revocation: new AbortController(), changed: false };
        return { state: "on", relativeDirectory: choices[0].relativeDirectory };
      } catch { return blocked("worktree_unverified"); }
      finally { pending = false; }
    },
    tokenForSession(sessionId: string): object | undefined {
      return pair?.members.some(member => member.choice.sessionId === sessionId) ? pair.token : undefined;
    },
    forRun(sessionId: string, runId: string, root: string | undefined, expectedBoundAt: number | undefined,
      token: object, isRunCurrent: () => boolean): CodeWritePilotRun | undefined {
      const current = pair, member = current?.members.find(s => s.choice.sessionId === sessionId);
      if (!current || current.token !== token || !member) return undefined;
      const isCurrent = () => !current.revocation.signal.aborted && pair === current && !current.changed
        && open() && isRunCurrent() && !!root && samePath(root, member.binding.root)
        && expectedBoundAt === member.binding.boundAt && current.members.every(genuine);
      return Object.freeze({
        sessionId, runId, root: member.binding.root, relativeDirectory: member.choice.relativeDirectory, directory: member.directory,
        bindingGeneration: member.binding.boundAt, workspace: member.workspace, scope: member.scope,
        signal: current.revocation.signal, isCurrent,
      });
    },
    stop(sessionId: string): CodeWritePilotStatus {
      if (!pair?.members.some(member => member.choice.sessionId === sessionId)) return off;
      const old = pair;
      pair = undefined;
      invalidate(old);
      return off;
    },
    invalidateSession,
    invalidateSelection(): void {
      changes++;
      if (pair) invalidate(pair);
    },
    dispose(): void {
      disposed = true;
      detach();
      if (pair) invalidate(pair);
      pair = undefined;
    },
  };
}
export type CodeWritePilot = ReturnType<typeof createCodeWritePilot>;
