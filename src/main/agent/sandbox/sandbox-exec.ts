import * as path from "node:path";
import { logger, LogTag } from "../../base/logging/logger";
import { getCurrentLevel } from "../../platform/permission/permission";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";
import { fireflyEnvironment } from "../../../shared/firefly-environment";
import { sandboxPolicy } from "./srt-policy";

type Runtime = typeof import("@anthropic-ai/sandbox-runtime");
let runtime: Runtime | undefined;
let windowsRuntime: ReturnType<Runtime["resolveSrtWin"]> | undefined;
let disabled = false, initialized = false, busy = false, unsafeReset = false;
let failures = 0, failedSession: string | undefined;

function unpacked(value: string): string {
  const sep = path.sep;
  return value.replace(sep + "app.asar" + sep, sep + "app.asar.unpacked" + sep);
}

export async function initSandbox(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const flag = fireflyEnvironment(process.env, "FIREFLY_SRT");
  disabled = process.platform !== "win32" || flag === "0" || flag === "false";
  if (disabled) return;
  try {
    const sdk = await import("@anthropic-ai/sandbox-runtime");
    windowsRuntime = sdk.resolveSrtWin({ path: unpacked(sdk.VENDORED_SRT_WIN_EXE) });
    runtime = sdk;
    await sdk.checkWindowsSandboxStatusAsync({ srtWin: windowsRuntime });
  } catch {
    logger.warn(LogTag.Runtime, "[Sandbox] SRT status unavailable; restricted launches require a fresh readiness check");
  }
}

export function isSandboxReady(): boolean { return !!runtime && !!windowsRuntime && !disabled && !unsafeReset; }
export type SandboxWrapOutcome =
  | { ok: true; argv: string[]; env: NodeJS.ProcessEnv; release: () => Promise<void>; recheck: () => void; quarantine: () => void }
  | { ok: false; reason: "disabled" | "not_ready" | "wrap_failed"; detail?: string };

// The Windows ACL session is process-wide, not scoped to an execution queue.
// Acquire before the first await; only the owner may reset it, after actual close.
export async function wrapWithSandbox(command: string, cwd?: string, binShell?: string,
  level: AgentFileAccessLevel = getCurrentLevel(), trustedWorkspaceRoot?: string): Promise<SandboxWrapOutcome> {
  if (disabled || process.platform !== "win32") return { ok: false, reason: "disabled" };
  if (level === "full") return { ok: false, reason: "disabled", detail: "full level" };
  const sdk = runtime, srtWin = windowsRuntime;
  if (!sdk || !srtWin || unsafeReset || busy || !trustedWorkspaceRoot || !cwd) return { ok: false, reason: "not_ready" };
  busy = true;
  let handedOff = false, initializing = false, released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      if (initializing) await sdk.SandboxManager.reset();
    } catch {
      unsafeReset = true;
      logger.error(LogTag.Runtime, "[Sandbox] SRT reset failed; refusing further restricted launches");
    } finally { busy = false; }
  };
  const key = JSON.stringify([level, trustedWorkspaceRoot]);
  let reason: "not_ready" | "wrap_failed" = "not_ready";
  try {
    if (key === failedSession && failures >= 3) return { ok: false, reason };
    if (key !== failedSession) failures = 0;
    // Do not install, rotate credentials or prompt for elevation from a command.
    const status = await sdk.checkWindowsSandboxStatusAsync({ srtWin });
    if (!status.user.provisioned || !status.user.credPresent || !["installed", "cannot-read"].includes(status.wfp.state)) return { ok: false, reason };
    const { filesystem, directory, identity } = sandboxPolicy(level, trustedWorkspaceRoot, cwd);
    const recheck = () => {
      if (released || unsafeReset || sandboxPolicy(level, trustedWorkspaceRoot, cwd).identity !== identity) {
        throw Error("SRT_BINDING_CHANGED");
      }
    };
    initializing = true;
    await sdk.SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [] }, filesystem, windows: { srtWin: { path: srtWin.exe } },
    });
    failedSession = undefined;
    failures = 0;
    reason = "wrap_failed";
    const { denyRead, denyWrite } = filesystem;
    const wrapped = await sdk.SandboxManager.wrapWithSandboxArgv(command, binShell,
      { filesystem: { denyRead, denyWrite } }, undefined, directory, undefined);
    const prefix = [srtWin.exe, ...srtWin.prependArgs, "exec"];
    if (!Array.isArray(wrapped?.argv) || wrapped.argv.length <= prefix.length ||
        !prefix.every((arg, i) => wrapped.argv[i] === arg) ||
        !wrapped.argv.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
        !wrapped.env || typeof wrapped.env !== "object") return { ok: false, reason };
    recheck();
    handedOff = true;
    return { ok: true, argv: wrapped.argv, env: wrapped.env, release, recheck, quarantine: () => { unsafeReset = true; } };
  } catch {
    if (reason === "not_ready") { failedSession = key; failures++; }
    return { ok: false, reason };
  } finally {
    if (!handedOff) await release();
  }
}
