import { randomUUID } from "node:crypto";
import type { DirectBackgroundJobCreation } from "../../agent/tools/builtin-tools/shell-job-origin";
import type { HostBackgroundJobMetadata } from "../../agent/tools/builtin-tools/shell-job-manager";
import type { TerminalRequester } from "../../platform/user-terminal/terminal-owner";
import {
  parseTerminalListJobs, parseTerminalStopJob, type TerminalError, type TerminalJobItem,
  type TerminalJobsResult, type TerminalListJobsRequest, type TerminalReply, type TerminalStopJobRequest, type TerminalStopJobResult,
} from "../../../shared/user-terminal-types";

/** Main-only provenance; never received from the renderer. */
export interface TerminalJobCreationScope {
  sessionId: string;
  mode: "work" | "code";
  root: string;
  bindingId: string;
  storageIdentity: object;
}
export interface TerminalJobScope extends TerminalJobCreationScope {
  signal: AbortSignal;
  current(): boolean;
}
export interface TerminalJobsOwnerDependencies {
  /** Verify ORIGINAL run authority against the actual AGUI direct run,
   * original host binding and current account/storage. No foreground-view requirement.
   */
  captureCreationScope(origin: DirectBackgroundJobCreation): TerminalJobCreationScope | null;
  /** Fresh live user document/binding capture in any known permission tier. */
  captureJobScope(requester: TerminalRequester, sessionId: string): TerminalJobScope | null;
  subscribeCreated(listener: (origin: DirectBackgroundJobCreation) => void): () => void;
}

const MAX_METADATA = 128;
interface OwnedJob {
  token: string;
  owner: Readonly<TerminalJobCreationScope>;
  origin: DirectBackgroundJobCreation;
}
const ok = <T>(value: T): TerminalReply<T> => ({ ok: true, value });
const no = <T>(code: TerminalError): TerminalReply<T> => ({ ok: false, code });
const same = (a: TerminalJobCreationScope, b: TerminalJobCreationScope): boolean =>
  a.sessionId === b.sessionId && a.mode === b.mode && a.root === b.root
  && a.bindingId === b.bindingId && a.storageIdentity === b.storageIdentity;
function current(scope: TerminalJobScope): boolean {
  try { return !scope.signal.aborted && scope.current() === true && !scope.signal.aborted; }
  catch { return false; }
}
function originalCurrent(origin: DirectBackgroundJobCreation): boolean {
  try { return origin.workspaceAuthority.directoryCurrent() === true; }
  catch { return false; }
}
function metadata(token: string, source: HostBackgroundJobMetadata): TerminalJobItem | null {
  // Construct the public projection explicitly; never spread internal records.
  const { phase, status, processSettled, startedAt, durationMs, totalBytes, exitCode, shell } = source;
  if (!["running", "stopping", "settled", "unknown"].includes(phase)
    || !["running", "exited", "timed_out", "stopped", "failed"].includes(status)
    || typeof processSettled !== "boolean" || typeof startedAt !== "string" || startedAt.length > 64
    || !Number.isFinite(durationMs) || durationMs < 0 || !Number.isSafeInteger(totalBytes) || totalBytes < 0
    || (exitCode !== null && !Number.isSafeInteger(exitCode)) || !["cmd", "bash", "powershell", "other"].includes(shell)) return null;
  return { jobToken: token, phase, status, processSettled, startedAt, durationMs, totalBytes, exitCode, shell };
}

/** A separate user-owned metadata/STOP owner; opening/closing PTY never controls these jobs. */
export function createTerminalJobsOwner(deps: TerminalJobsOwnerDependencies) {
  const records = new Map<string, OwnedJob>();
  const seen = new WeakSet<object>();
  // Bound omission tracking as well as the records themselves. Never leak the
  // existence/count of any other account's jobs. An exceptional cap saturation
  // is reported as incomplete coverage for that account, not a task status.
  const omitted = new WeakMap<object, Set<string>>();
  const saturated = new WeakSet<object>();
  let disposed = false;

  const scopeKey = (scope: TerminalJobCreationScope) => JSON.stringify([scope.sessionId, scope.mode, scope.bindingId]);
  function flagOmission(scope: TerminalJobCreationScope): void {
    let set = omitted.get(scope.storageIdentity);
    if (!set) { set = new Set(); omitted.set(scope.storageIdentity, set); }
    if (set.size >= MAX_METADATA && !set.has(scopeKey(scope))) saturated.add(scope.storageIdentity);
    else set.add(scopeKey(scope));
  }
  const truncated = (scope: TerminalJobCreationScope) =>
    saturated.has(scope.storageIdentity) || Boolean(omitted.get(scope.storageIdentity)?.has(scopeKey(scope)));

  function room(): boolean {
    if (records.size < MAX_METADATA) return true;
    // No implicit cancellation. Only replace an already settled/missing
    // record, reading the existing metadata-only capability (no log access).
    for (const [token, record] of records) {
      let snapshot: HostBackgroundJobMetadata | null;
      try { snapshot = record.origin.control.snapshot(); }
      catch { continue; }
      if (!snapshot || snapshot.processSettled) {
        records.delete(token);
        if (snapshot) flagOmission(record.owner);
        return true;
      }
    }
    return false;
  }

  function created(origin: DirectBackgroundJobCreation): void {
    if (disposed || seen.has(origin.control)) return;
    // One creation capability only. A rejected/retired/omitted event cannot be
    // replayed after a workspace or account change to manufacture authority.
    seen.add(origin.control);
    if (!originalCurrent(origin)) return;
    let scope: TerminalJobCreationScope | null;
    try { scope = deps.captureCreationScope(origin); }
    catch { return; }
    const binding = origin.workspaceAuthority.binding;
    if (!scope || scope.sessionId !== origin.sessionId || scope.mode !== origin.mode
      || scope.root !== binding.workspaceRoot || !binding.bindingId || scope.bindingId !== binding.bindingId
      || typeof scope.storageIdentity !== "object" || scope.storageIdentity === null
      || !originalCurrent(origin)) return;
    if (!room()) { flagOmission(scope); return; }
    if (!originalCurrent(origin)) return;
    const token = randomUUID();
    records.set(token, { token, owner: Object.freeze({ ...scope }), origin });
  }
  const unsubscribe = deps.subscribeCreated(created);

  function scopeFor(requester: TerminalRequester, sessionId: string): TerminalJobScope | null {
    if (disposed) return null;
    let scope: TerminalJobScope | null;
    try { scope = deps.captureJobScope(requester, sessionId); }
    catch { return null; }
    return scope && scope.sessionId === sessionId && current(scope) ? scope : null;
  }
  function belongs(record: OwnedJob, scope: TerminalJobScope): boolean {
    if (!same(record.owner, scope)) return false;
    if (!originalCurrent(record.origin)) {
      // Once a revoked incarnation is observed, remove it permanently.
      records.delete(record.token);
      return false;
    }
    return current(scope);
  }

  function list(requester: TerminalRequester, request: TerminalListJobsRequest): TerminalReply<TerminalJobsResult> {
    const parsed = parseTerminalListJobs(request);
    if (!parsed) return no("invalid_request");
    const scope = scopeFor(requester, parsed.sessionId);
    if (!scope) return no("unauthorized");
    const jobs: TerminalJobItem[] = [];
    for (const record of records.values()) {
      if (!belongs(record, scope)) continue;
      let real: HostBackgroundJobMetadata | null;
      try { real = record.origin.control.snapshot(); }
      catch { continue; }
      if (!real) { records.delete(record.token); continue; }
      if (!belongs(record, scope)) continue;
      const projected = metadata(record.token, real);
      if (projected) jobs.push(projected);
    }
    if (!current(scope)) return no("unauthorized");
    jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.jobToken.localeCompare(b.jobToken));
    return ok({ available: true, jobs, ...(truncated(scope) ? { truncated: true } : {}) });
  }

  function stop(requester: TerminalRequester, request: TerminalStopJobRequest): TerminalReply<TerminalStopJobResult> {
    const parsed = parseTerminalStopJob(request);
    if (!parsed) return no("invalid_request");
    const scope = scopeFor(requester, parsed.sessionId);
    const record = records.get(parsed.jobToken);
    if (!scope || !record || !belongs(record, scope)) return no("unauthorized");
    let real: HostBackgroundJobMetadata | null;
    try {
      // Cancellation only, by the exact live user owner. The underlying
      // existing job's stop implementation is the sole execution authority.
      if (!current(scope)) return no("unauthorized");
      real = record.origin.control.stop();
    } catch { return no("unavailable"); }
    if (!real) { records.delete(record.token); return no("unavailable"); }
    if (!belongs(record, scope)) return no("unauthorized");
    const projected = metadata(record.token, real);
    if (!projected) return no("unavailable");
    return ok({ jobToken: record.token, phase: projected.phase, processSettled: projected.processSettled });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    records.clear();
    unsubscribe();
    // User Inspector closes; actual Agent jobs keep their existing lifecycle.
  }

  return { list, stop, dispose };
}
export type TerminalJobsOwner = ReturnType<typeof createTerminalJobsOwner>;
