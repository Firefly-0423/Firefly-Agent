import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DirectControlAction } from "./direct-control-action";
import { prepareDirectControlProcess, type PreparedControlProcess } from "./direct-control-process";
import type { TargetWindowIdentity } from "./lease-gate";

const helperNames = {
  calculator: "firefly-cua-calculator.exe",
  notepad: "firefly-cua-notepad.exe",
} as const;
const supervisorName = "firefly-cua-supervisor.exe";

function packagedBinary(bin: string, name: string): string | null {
  try {
    const file = path.win32.join(bin, name);
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink()
        || realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return null;
    return file;
  } catch {
    return null;
  }
}

/** Each new app can provide a helper for the same prepared/invoke/receipt protocol.
 * The executable and supervisor are fixed packaged resources, never tool input.
 */
export function createPackagedDirectControlBackend(resourcesDirectory: string) {
  const active = new Set<{ abort: AbortController; prepared: Promise<PreparedControlProcess | null> }>();
  const bin = process.platform === "win32" && path.win32.isAbsolute(resourcesDirectory)
    ? path.win32.join(resourcesDirectory, "bin")
    : null;
  function binaries(app: DirectControlAction["app"]) {
    if (!bin) return null;
    const supervisor = packagedBinary(bin, supervisorName);
    const helper = packagedBinary(bin, helperNames[app]);
    return supervisor && helper ? { bin, supervisor, helper } : null;
  }
  return {
    async stopAll(): Promise<boolean> {
      const operations = [...active];
      for (const operation of operations) operation.abort.abort();
      await Promise.all(operations.map(async operation => {
        try {
          const prepared = await operation.prepared;
          await prepared?.close();
        } catch {
          // The child remains active until its actual close event.
        }
      }));
      return active.size === 0;
    },
    isAvailable() {
      return binaries("calculator") !== null && binaries("notepad") !== null;
    },
    async prepare(action: DirectControlAction, target: TargetWindowIdentity, signal?: AbortSignal):
    Promise<PreparedControlProcess | null> {
      if (signal?.aborted || !/^[1-9]\d{0,9}$/.test(target.hwnd)
          || Number(target.hwnd) > 0xffffffff
          || !Number.isSafeInteger(target.pid) || target.pid <= 0 || target.pid > 0xffffffff
          || !Number.isSafeInteger(target.windowsSessionId) || target.windowsSessionId <= 0
          || target.windowsSessionId > 0xffffffff
          || !Number.isSafeInteger(target.processStartTime) || target.processStartTime <= 0) return null;
      const launch = binaries(action.app);
      if (!launch) return null;
      const { hwnd, pid, processStartTime, windowsSessionId } = target;
      const request = action.app === "calculator" ? { hwnd, pid, processStartTime, windowsSessionId, ...(target.calculatorChild ? { calculatorChild: target.calculatorChild } : {}), key: action.key }
        : action.kind === "focus-editor" ? { hwnd, pid, processStartTime, windowsSessionId, kind: action.kind }
          : { hwnd, pid, processStartTime, windowsSessionId, kind: action.kind, text: action.text };
      const child = spawn(launch.supervisor, ["--", launch.helper], {
        shell: false, windowsHide: true, cwd: launch.bin, stdio: ["pipe", "pipe", "pipe"],
      });
      const abort = new AbortController();
      const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const prepared = prepareDirectControlProcess(child, request, { signal: combined });
      const operation = { abort, prepared };
      active.add(operation);
      child.once("close", () => { active.delete(operation); });
      return prepared;
    },
  };
}
