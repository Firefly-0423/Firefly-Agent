import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildToolExecutionEnv } from "../../base/security/child-process-env";
import type { ResolvedGitExecutable } from "./git-executable";

const executeGit = promisify(execFile);
type WorkspaceEvidence = { root: string; repository?: string; worktree?: string; linkedRoot: boolean };
/** Opaque caller-owned proof of the already-authorized workspace, never built from model arguments. */
export type GitWriteWorkspace = Readonly<{ root: string }>;
/** Parallel mode needs a verified, independently authorized directory list. */
export type GitDirectoryWriteScope = Readonly<{ workspace: GitWriteWorkspace }>;
export type RepositoryWriteLease = { assertTarget(absolute: string): void; release(): void };
const workspaces = new WeakMap<GitWriteWorkspace, WorkspaceEvidence>();
type Scope = { relative: readonly string[]; absolute: readonly string[] };
const scopes = new WeakMap<GitDirectoryWriteScope, Scope>();
const stable = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
const realDirectory = (value: string): string => {
  const real = fs.realpathSync.native(value);
  if (!fs.statSync(real).isDirectory()) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
  return path.normalize(real);
};
function contains(parent: string, child: string): boolean {
  const rel = path.relative(stable(parent), stable(child));
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}
const overlap = (left: string, right: string) => contains(left, right) || contains(right, left);
const directoriesOverlap = (left: Scope, right: Scope) => left.relative.some(from => right.relative.some(to => overlap(from, to)));

function locallyNamedPath(value: string): boolean {
  return path.isAbsolute(value) && (process.platform === "win32"
    ? /^[A-Za-z]:[\\/]/.test(value) && !value.slice(2).includes(":")
    : !value.startsWith("//"));
}

/** An unbound workspace cannot prove that it is different from any active writer. */
export function unboundTaskWriteWorkspace(): GitWriteWorkspace {
  const handle = Object.freeze({ root: "" });
  workspaces.set(handle, { root: "", linkedRoot: false });
  return handle;
}

/** Read-only Git data. Unknown topology is usable solely under the conservative serial lease. */
export async function inspectGitWriteWorkspace(
  authorizedRoot: string, executable: ResolvedGitExecutable | null, signal?: AbortSignal, options?: { localPathsOnly: true },
): Promise<GitWriteWorkspace> {
  signal?.throwIfAborted();
  const readDirectory = (value: string) => {
    if (!path.isAbsolute(value) || options?.localPathsOnly && !locallyNamedPath(value)) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
    const canonical = realDirectory(value);
    if (options?.localPathsOnly && !locallyNamedPath(canonical)) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
    return canonical;
  };
  const root = readDirectory(authorizedRoot);
  const handle = Object.freeze({ root });
  let evidence: WorkspaceEvidence = { root, linkedRoot: false };
  if (executable) {
    try {
      const { stdout } = await executeGit(executable.command,
        ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
          cwd: root, env: { ...buildToolExecutionEnv(), ...(executable.source === "bundled" ? executable.env : undefined) },
          timeout: 3_000, maxBuffer: 16_384, windowsHide: true, signal,
        });
      const paths = stdout.trim().split(/\r?\n/);
      if (paths.length !== 3 || paths.some(value => !path.isAbsolute(value))) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
      const [top, worktree, repository] = paths.map(readDirectory);
      if (!contains(top, root)) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
      const gitWorktrees = path.join(repository, "worktrees");
      evidence = { root, repository, worktree,
        linkedRoot: stable(top) === stable(root) && stable(worktree) !== stable(repository)
          && stable(worktree) !== stable(gitWorktrees) && contains(gitWorktrees, worktree) };
    } catch { signal?.throwIfAborted(); }
  }
  workspaces.set(handle, evidence);
  return handle;
}

function readDirectorySelection(evidence: WorkspaceEvidence, relativeDirectories: readonly string[], localOnly = false): Scope {
  const relative: string[] = [], absolute: string[] = [];
  for (const item of relativeDirectories) {
    if (!item || /\0/.test(item) || path.isAbsolute(item) || item.split(/[\\/]/).some(part => part === "." || part === ".." || part.toLowerCase() === ".git"))
      throw Error("GIT_TASK_WRITE_SCOPE_INVALID");
    const target = path.resolve(evidence.root, item);
    if (!contains(evidence.root, target) || stable(evidence.root) === stable(target))
      throw Error("GIT_TASK_WRITE_SCOPE_INVALID");
    if (localOnly) {
      if (process.platform === "win32" && item.includes(":")) throw Error("GIT_TASK_WRITE_SCOPE_INVALID");
      // Check each selected path component without walking a linked directory
      // outside the bound root. The final realpath comparison is still required.
      let current = evidence.root;
      for (const component of path.relative(evidence.root, target).split(path.sep)) {
        current = path.join(current, component);
        if (!fs.lstatSync(current).isDirectory()) throw Error("GIT_TASK_WRITE_SCOPE_INVALID");
      }
    }
    const resolved = realDirectory(target);
    if (stable(target) !== stable(resolved) || !contains(evidence.root, resolved) || stable(evidence.root) === stable(resolved))
      throw Error("GIT_TASK_WRITE_SCOPE_INVALID");
    const rel = path.relative(evidence.root, resolved);
    if (!relative.some(existing => stable(existing) === stable(rel))) { relative.push(rel); absolute.push(resolved); }
  }
  return { relative, absolute };
}

export function prepareGitDirectoryWriteScope(workspace: GitWriteWorkspace, relativeDirectories: readonly string[]): GitDirectoryWriteScope {
  const evidence = workspaces.get(workspace);
  if (!evidence?.linkedRoot || !relativeDirectories.length) throw Error("GIT_TASK_WORKTREE_UNVERIFIED");
  const selection = readDirectorySelection(evidence, relativeDirectories);
  const scope = Object.freeze({ workspace });
  scopes.set(scope, selection);
  return scope;
}

export type GitDirectoryPairVerdict = "disjoint" | "worktree_unverified" | "different_repository" | "worktree_overlap"
  | "directory_overlap" | "invalid_directories";
type SelectedWorktree = Readonly<{ workspace: GitWriteWorkspace; relativeDirectories: readonly string[] }>;

/** Topology observation only: no write scope, reservation, or path leaves this function. */
export function preflightGitDirectoryPair(left: SelectedWorktree, right: SelectedWorktree): GitDirectoryPairVerdict {
  const a = workspaces.get(left.workspace), b = workspaces.get(right.workspace);
  if (!a?.linkedRoot || !b?.linkedRoot || !a.repository || !b.repository || !a.worktree || !b.worktree
    || ![a.root, a.repository, a.worktree, b.root, b.repository, b.worktree].every(locallyNamedPath)) return "worktree_unverified";
  if (stable(a.repository) !== stable(b.repository)) return "different_repository";
  if (overlap(a.root, b.root) || stable(a.worktree) === stable(b.worktree)) return "worktree_overlap";
  if (!left.relativeDirectories.length || !right.relativeDirectories.length) return "invalid_directories";
  try {
    const first = readDirectorySelection(a, left.relativeDirectories, true);
    const second = readDirectorySelection(b, right.relativeDirectories, true);
    return directoriesOverlap(first, second) ? "directory_overlap" : "disjoint";
  } catch { return "invalid_directories"; }
}

type Claim = { evidence: WorkspaceEvidence; scope?: Scope };
type Waiting = Claim & {
  grant(lease: RepositoryWriteLease): void; reject(reason: unknown): void;
  signal?: AbortSignal; detach(): void;
};
function conflict(left: Claim, right: Claim): boolean {
  const a = left.evidence, b = right.evidence;
  // Unresolved topology cannot be considered a different repository.
  if (!a.repository || !b.repository || overlap(a.root, b.root)) return true;
  if (stable(a.repository) !== stable(b.repository)) return false;
  return !left.scope || !right.scope || !a.worktree || !b.worktree || stable(a.worktree) === stable(b.worktree)
    || directoriesOverlap(left.scope, right.scope);
}

function assertWithinDirectories(absolute: string, directories: readonly string[]): void {
  if (!path.isAbsolute(absolute)) throw Error("GIT_TASK_WRITE_OUTSIDE_SCOPE");
  const target = path.normalize(absolute);
  if (!directories.some(scope => contains(scope, target) && stable(scope) !== stable(target)))
    throw Error("GIT_TASK_WRITE_OUTSIDE_SCOPE");
  // A new target can be checked against the nearest existing, real ancestor.
  for (let existing = target; ; existing = path.dirname(existing)) {
    try {
      if (stable(fs.realpathSync.native(existing)) !== stable(existing)) throw Error("GIT_TASK_WRITE_OUTSIDE_SCOPE");
      if (existing === target) {
        const stat = fs.statSync(existing);
        if (!stat.isFile() || stat.nlink > 1) throw Error("GIT_TASK_WRITE_OUTSIDE_SCOPE");
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing || !directories.some(directory => contains(directory, parent))) throw Error("GIT_TASK_WRITE_OUTSIDE_SCOPE");
    }
  }
}

/** Existing permissions still guard the actual tool. This lease only constrains scheduling/target ownership. */
export class RepositoryTaskWriteLeases {
  private active = new Set<Claim>();
  private waiting: Waiting[] = [];

  acquire(workspace: GitWriteWorkspace, scope?: GitDirectoryWriteScope, signal?: AbortSignal): Promise<RepositoryWriteLease> {
    const evidence = workspaces.get(workspace), scoped = scope && scopes.get(scope);
    if (!evidence || scope && (!scoped || scope.workspace !== workspace))
      return Promise.reject(Error("GIT_TASK_WRITE_SCOPE_INVALID"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((grant, reject) => {
      const cancel = () => {
        const index = this.waiting.indexOf(queued);
        if (index < 0) return;
        this.waiting.splice(index, 1); queued.detach();
        reject(signal?.reason); this.pump();
      };
      const queued: Waiting = { evidence, scope: scoped, grant, reject, signal,
        detach: () => signal?.removeEventListener("abort", cancel) };
      this.waiting.push(queued); signal?.addEventListener("abort", cancel, { once: true });
      this.pump();
    });
  }

  private pump(): void {
    // A later unrelated repository may proceed, but never overtake an earlier conflicting writer.
    for (let index = 0; index < this.waiting.length;) {
      const pending = this.waiting[index];
      if (pending.signal?.aborted) {
        this.waiting.splice(index, 1); pending.detach(); pending.reject(pending.signal.reason); continue;
      }
      if ([...this.active, ...this.waiting.slice(0, index)].some(other => conflict(pending, other))) { index++; continue; }
      this.waiting.splice(index, 1); pending.detach();
      this.active.add(pending);
      pending.grant({
        assertTarget: (absolute: string) => {
          if (!this.active.has(pending) || pending.signal?.aborted) throw Error("GIT_TASK_WRITE_NOT_HELD");
          if (pending.scope) assertWithinDirectories(absolute, pending.scope.absolute);
        },
        release: () => { if (this.active.delete(pending)) this.pump(); },
      });
    }
  }
}
export const repositoryTaskWriteLeases = new RepositoryTaskWriteLeases();
