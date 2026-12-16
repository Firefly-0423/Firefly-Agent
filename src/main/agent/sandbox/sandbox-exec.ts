import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { logger, LogTag } from "../../base/logging/logger";
import { getCurrentLevel } from "../../platform/permission/permission";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";
import { fireflyEnvironment } from "../../../shared/firefly-environment";
import { sandboxPolicy } from "./srt-policy";

type Runtime = typeof import("@anthropic-ai/sandbox-runtime");
type SrtWinHandle = ReturnType<Runtime["resolveSrtWin"]>;
export type PersistentGrantSnapshot = {
  supported: boolean;
  state: "unreported" | "none" | "present" | "unknown";
  roots: string[];
  pending: string[];
};
export type ForgetGrantOutcome = { ok: boolean; status?: string };
export interface PersistentGrantOps {
  query: (srtWin: SrtWinHandle) => Promise<PersistentGrantSnapshot>;
  forget: (srtWin: SrtWinHandle, root: string) => Promise<ForgetGrantOutcome>;
}

let runtime: Runtime | undefined;
let windowsRuntime: SrtWinHandle | undefined;
let disabled = false, initialized = false, busy = false, unsafeReset = false;
let failures = 0, failedSession: string | undefined;

export function normalizeWinGrantPath(value: string): string {
  let normalized = value.trim();
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = "\\\\" + normalized.slice(8);
  } else if (/^\\\\\?\\[A-Za-z]:/.test(normalized)) {
    normalized = normalized.slice(4);
  }
  if (process.platform === "win32" && normalized) {
    try {
      if (fs.existsSync(normalized)) {
        normalized = fs.realpathSync.native(normalized);
      }
    } catch { /* fall back to lexical normalization */ }
  }
  normalized = normalized.replace(/\//g, "\\");
  if (!/^[A-Za-z]:\\?$/.test(normalized)) {
    normalized = normalized.replace(/\\+$/, "");
  } else if (/^[A-Za-z]:$/.test(normalized)) {
    normalized += "\\";
  }
  return normalized.toLowerCase();
}

function runSrtWinExec(exe: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, encoding: "utf8", timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : error ? -1 : 0;
      resolve({ code, stdout: (stdout ?? "").trim(), stderr: (stderr ?? "").trim() });
    });
  });
}

const defaultPersistentGrantOps: PersistentGrantOps = {
  async query(srtWin) {
    if (!fs.existsSync(srtWin.exe)) {
      return { supported: false, state: "unreported", roots: [], pending: [] };
    }
    const result = await runSrtWinExec(srtWin.exe, [...srtWin.prependArgs, "user", "status"], 15_000);
    if (result.code !== 0) {
      return { supported: true, state: "unknown", roots: [], pending: [] };
    }
    try {
      const parsed = JSON.parse(result.stdout) as {
        persistent_grants?: { state?: unknown; roots?: unknown; pending?: unknown };
      };
      if (parsed.persistent_grants === undefined) {
        return { supported: false, state: "unreported", roots: [], pending: [] };
      }
      const rawState = parsed.persistent_grants?.state;
      const state = rawState === "none" || rawState === "present" ? rawState : "unknown";
      const roots = Array.isArray(parsed.persistent_grants?.roots)
        ? parsed.persistent_grants.roots.filter((item): item is string => typeof item === "string")
        : [];
      const pending = Array.isArray(parsed.persistent_grants?.pending)
        ? parsed.persistent_grants.pending.filter((item): item is string => typeof item === "string")
        : [];
      return { supported: true, state, roots, pending };
    } catch {
      return { supported: true, state: "unknown", roots: [], pending: [] };
    }
  },
  async forget(srtWin, root) {
    if (!fs.existsSync(srtWin.exe)) {
      return { ok: false, status: "exe_missing" };
    }
    const result = await runSrtWinExec(srtWin.exe, [...srtWin.prependArgs, "acl", "forget", root, "--json"], 60_000);
    try {
      const parsed = JSON.parse(result.stdout) as Array<{ path?: unknown; status?: unknown }>;
      if (!Array.isArray(parsed) || parsed.length === 0) {
        return { ok: false, status: "empty_json" };
      }
      const targetNorm = normalizeWinGrantPath(root);
      const matched = parsed.find((entry) => typeof entry?.path === "string" && normalizeWinGrantPath(entry.path) === targetNorm)
        ?? (parsed.length === 1 ? parsed[0] : undefined);
      const status = typeof matched?.status === "string" ? matched.status : undefined;
      const ok = result.code === 0 && (status === "removed" || status === "absent");
      return { ok, status };
    } catch {
      return { ok: false, status: result.code === 0 ? "bad_json" : `exit_${result.code}` };
    }
  },
};

let persistentGrantOps: PersistentGrantOps = defaultPersistentGrantOps;

/** @internal Test-only hook to stub persistent grant status and revocation. */
export function __setPersistentGrantOpsForTest(ops?: PersistentGrantOps): void {
  persistentGrantOps = ops ?? defaultPersistentGrantOps;
}

/** @internal Test-only hook to override the srt-win executable path on Windows. */
export function __setSrtWinExeForTest(exePath?: string): void {
  if (!runtime) return;
  const target = exePath ?? unpacked(runtime.VENDORED_SRT_WIN_EXE);
  windowsRuntime = runtime.resolveSrtWin({ path: target });
}

function unpacked(value: string): string {
  const sep = path.sep;
  return value.replace(sep + "app.asar" + sep, sep + "app.asar.unpacked" + sep);
}

export async function initSandbox(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const flag = fireflyEnvironment(process.env, "FIREFLY_SRT");
  disabled = (process.platform !== "win32" && process.platform !== "linux") || flag === "0" || flag === "false";
  if (disabled) return;
  try {
    const sdk = await import("@anthropic-ai/sandbox-runtime");
    runtime = sdk;
    if (process.platform === "win32") {
      windowsRuntime = sdk.resolveSrtWin({ path: unpacked(sdk.VENDORED_SRT_WIN_EXE) });
      await sdk.checkWindowsSandboxStatusAsync({ srtWin: windowsRuntime });
    } else {
      await (sdk.SandboxManager.checkDependenciesAsync?.() ?? Promise.resolve(sdk.SandboxManager.checkDependencies()));
    }
  } catch {
    logger.warn(LogTag.Runtime, "[Sandbox] SRT status unavailable; restricted launches require a fresh readiness check");
  }
}

export function isSandboxReady(): boolean {
  if (disabled || unsafeReset || !runtime) return false;
  return process.platform === "win32" ? !!windowsRuntime : process.platform === "linux";
}
export type SandboxWrapOutcome =
  | { ok: true; argv: string[]; env: NodeJS.ProcessEnv; release: () => Promise<void>; recheck: () => void; quarantine: () => void }
  | { ok: false; reason: "disabled" | "not_ready" | "wrap_failed"; detail?: string };

// The Windows ACL session is process-wide, not scoped to an execution queue.
// Acquire before the first await; only the owner may reset it, after actual close.
export async function wrapWithSandbox(command: string, cwd?: string, binShell?: string,
  level: AgentFileAccessLevel = getCurrentLevel(), trustedWorkspaceRoot?: string): Promise<SandboxWrapOutcome> {
  if (disabled || (process.platform !== "win32" && process.platform !== "linux")) return { ok: false, reason: "disabled" };
  if (level === "full") return { ok: false, reason: "disabled", detail: "full level" };
  const sdk = runtime;
  if (!sdk || unsafeReset || busy || !trustedWorkspaceRoot || !cwd) return { ok: false, reason: "not_ready" };
  if (process.platform === "win32" && !windowsRuntime) return { ok: false, reason: "not_ready" };
  const srtWin = windowsRuntime;
  busy = true;
  let handedOff = false, initializing = false, released = false;
  let newlyGrantedWriteRoots: string[] = [];
  let trackedGrantOps = false;
  const release = async () => {
    if (released) return;
    released = true;
    let failed = false;
    try {
      if (initializing) {
        try {
          await sdk.SandboxManager.reset();
        } catch {
          failed = true;
        }
      }
      if (process.platform === "win32" && srtWin && initializing && trackedGrantOps && newlyGrantedWriteRoots.length > 0) {
        try {
          for (const root of newlyGrantedWriteRoots) {
            const outcome = await persistentGrantOps.forget(srtWin, root);
            if (!outcome.ok) {
              failed = true;
              logger.error(LogTag.Runtime, `[Sandbox] Persistent write grant forget failed: status=${outcome.status ?? "unknown"}`);
            }
          }
          const after = await persistentGrantOps.query(srtWin);
          if (!after.supported || after.state === "unknown") {
            failed = true;
          } else {
            const afterRoots = new Set(after.roots.map(normalizeWinGrantPath));
            const afterPending = new Set(after.pending.map(normalizeWinGrantPath));
            for (const root of newlyGrantedWriteRoots) {
              const norm = normalizeWinGrantPath(root);
              if (afterRoots.has(norm) || afterPending.has(norm)) {
                failed = true;
                logger.error(LogTag.Runtime, "[Sandbox] Persistent write grant remained in roots or pending after forget");
              }
            }
          }
        } catch {
          failed = true;
        }
      }
      if (failed) {
        unsafeReset = true;
        logger.error(LogTag.Runtime, "[Sandbox] SRT reset or persistent grant revocation failed; refusing further restricted launches");
      }
    } finally { busy = false; }
  };
  const key = JSON.stringify([level, trustedWorkspaceRoot]);
  let reason: "not_ready" | "wrap_failed" = "not_ready";
  try {
    if (key === failedSession && failures >= 3) return { ok: false, reason };
    if (key !== failedSession) failures = 0;
    if (process.platform === "linux") {
      const deps = await (sdk.SandboxManager.checkDependenciesAsync?.() ?? Promise.resolve(sdk.SandboxManager.checkDependencies()));
      if (!deps || (Array.isArray(deps.errors) && deps.errors.length > 0)) {
        return { ok: false, reason: "not_ready", detail: "linux_deps_unavailable" };
      }
      const { filesystem, directory, identity } = sandboxPolicy(level, trustedWorkspaceRoot, cwd);
      const recheck = () => {
        if (released || unsafeReset || sandboxPolicy(level, trustedWorkspaceRoot, cwd).identity !== identity) {
          throw Error("SRT_BINDING_CHANGED");
        }
      };
      initializing = true;
      await sdk.SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [] }, filesystem,
      });
      failedSession = undefined;
      failures = 0;
      reason = "wrap_failed";
      const { allowWrite, denyRead, denyWrite } = filesystem;
      const wrapped = await sdk.SandboxManager.wrapWithSandboxArgv(command, binShell,
        { filesystem: { allowWrite, denyRead, denyWrite } }, undefined, directory, undefined);
      if (!Array.isArray(wrapped?.argv) || wrapped.argv.length !== 3 || wrapped.argv[1] !== "-c" ||
          typeof wrapped.argv[2] !== "string" || !wrapped.argv[2].includes("bwrap") ||
          !wrapped.argv.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
          !wrapped.env || typeof wrapped.env !== "object") return { ok: false, reason };
      recheck();
      handedOff = true;
      return { ok: true, argv: wrapped.argv, env: wrapped.env, release, recheck, quarantine: () => { unsafeReset = true; } };
    }
    // Do not install, rotate credentials or prompt for elevation from a command.
    const status = await sdk.checkWindowsSandboxStatusAsync({ srtWin: srtWin! });
    if (!status.user.provisioned || !status.user.credPresent || !["installed", "cannot-read"].includes(status.wfp.state)) return { ok: false, reason };
    const { filesystem, directory, identity } = sandboxPolicy(level, trustedWorkspaceRoot, cwd);
    const recheck = () => {
      if (released || unsafeReset || sandboxPolicy(level, trustedWorkspaceRoot, cwd).identity !== identity) {
        throw Error("SRT_BINDING_CHANGED");
      }
    };
    if (filesystem.allowWrite.length > 0) {
      const before = await persistentGrantOps.query(srtWin!);
      if (before.supported) {
        if (before.state === "unknown") {
          return { ok: false, reason: "not_ready", detail: "persistent_grants_unknown" };
        }
        const beforeRoots = new Set(before.roots.map(normalizeWinGrantPath));
        newlyGrantedWriteRoots = filesystem.allowWrite.filter((root) => !beforeRoots.has(normalizeWinGrantPath(root)));
        trackedGrantOps = true;
      }
    }
    initializing = true;
    await sdk.SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [] }, filesystem, windows: { srtWin: { path: srtWin!.exe } },
    });
    failedSession = undefined;
    failures = 0;
    reason = "wrap_failed";
    // Windows session-level write grants are already stamped at initialize(); per-exec allowWrite must stay empty.
    const { denyRead, denyWrite } = filesystem;
    const wrapped = await sdk.SandboxManager.wrapWithSandboxArgv(command, binShell,
      { filesystem: { allowWrite: [], denyRead, denyWrite } }, undefined, directory, undefined);
    const prefix = [srtWin!.exe, ...srtWin!.prependArgs, "exec"];
    if (!Array.isArray(wrapped?.argv) || wrapped.argv.length <= prefix.length ||
        !prefix.every((arg, i) => wrapped.argv[i] === arg) ||
        !wrapped.argv.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
        !wrapped.env || typeof wrapped.env !== "object") return { ok: false, reason };
    recheck();
    handedOff = true;
    return { ok: true, argv: wrapped.argv, env: wrapped.env, release, recheck, quarantine: () => { unsafeReset = true; } };
  } catch (failure) {
    const errorCode = failure && typeof failure === "object" && "code" in failure && typeof (failure as { code?: unknown }).code === "string"
      ? (failure as { code: string }).code
      : undefined;
    if (errorCode) {
      logger.warn(LogTag.Runtime, `[Sandbox] SRT ${reason} code=${errorCode}`);
    }
    if (reason === "not_ready") { failedSession = key; failures++; }
    return errorCode ? { ok: false, reason, detail: errorCode } : { ok: false, reason };
  } finally {
    if (!handedOff) await release();
  }
}
