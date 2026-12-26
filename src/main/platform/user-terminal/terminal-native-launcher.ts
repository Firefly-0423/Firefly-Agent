import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import type { TerminalTransport, TerminalTransportOptions } from "./terminal-owner";
import { NativeTerminalFrame, NATIVE_TERMINAL_LIMITS } from "./terminal-native-protocol";
import { createNativeTerminalTransport, type NativeTerminalCallbacks, type NativeTerminalConnection, type NativeTerminalDependencies } from "./terminal-native-transport";

const EXE = "firefly-user-terminal.exe";
const MANIFEST = "firefly-user-terminal-manifest.json";
const MANIFEST_MAX = 1024;
const EXE_MAX = 64 * 1024 * 1024;
const CONTROL_MAX = NATIVE_TERMINAL_LIMITS.prepareBytes + 9 * 2;
const INPUT_MAX = NATIVE_TERMINAL_LIMITS.queuedInputBytes + NATIVE_TERMINAL_LIMITS.inputFrames * 9;

export interface TerminalHelperLocation {
  readonly isPackaged: boolean;
  readonly appPath: string;
  readonly resourcesDirectory: string;
}
interface LauncherDependencies {
  readonly platform?: string;
  readonly arch?: string;
  readonly release?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
}
interface Manifest {
  schemaVersion: 1;
  binaryName: typeof EXE;
  platform: "win32";
  arch: "x64";
  size: number;
  sha256: string;
}
function samePath(a: string, b: string): boolean {
  const n = (s: string) => process.platform === "win32" ? path.normalize(s).toLowerCase() : path.normalize(s);
  return n(a) === n(b);
}
function manifestRecord(data: Buffer): Manifest | null {
  const x: unknown = JSON.parse(data.toString("utf8"));
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const v = x as Record<string, unknown>;
  if (Object.keys(v).sort().join(",") !== "arch,binaryName,platform,schemaVersion,sha256,size"
    || v.schemaVersion !== 1 || v.binaryName !== EXE || v.platform !== "win32" || v.arch !== "x64"
    || !Number.isSafeInteger(v.size) || Number(v.size) < 256 || Number(v.size) > EXE_MAX
    || typeof v.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.sha256)) return null;
  return v as unknown as Manifest;
}
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n
    && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function exactRead(fd: number, data: Buffer, pos: number): void {
  let used = 0;
  while (used < data.length) {
    const count = readSync(fd, data, used, data.length - used, pos + used);
    if (!count) throw new Error("Incomplete trusted helper");
    used += count;
  }
}
function checkedFile<T>(file: string, limit: number, inspect: (fd: number, size: number) => T): T {
  const original = lstatSync(file, { bigint: true });
  if (!original.isFile() || original.isSymbolicLink() || original.nlink !== 1n
    || original.size <= 0n || original.size > BigInt(limit) || !samePath(realpathSync.native(file), file))
    throw new Error("Invalid trusted helper file");
  const fd = openSync(file, "r");
  try {
    if (!sameFile(original, fstatSync(fd, { bigint: true }))) throw new Error("Helper changed");
    const inspected = inspect(fd, Number(original.size));
    if (!sameFile(original, fstatSync(fd, { bigint: true }))
      || !sameFile(original, lstatSync(file, { bigint: true })) || !samePath(realpathSync.native(file), file))
      throw new Error("Helper changed");
    return inspected;
  } finally { closeSync(fd); }
}
function validateDirectory(directory: string): void {
  // Only the host-configured, fixed package path. Never resolve a user
  // workspace, PATH, shell argument, or external process in this launcher.
  if (!path.isAbsolute(directory) || !samePath(realpathSync.native(directory), directory)) throw new Error("Invalid helper directory");
  const current = lstatSync(directory);
  if (!current.isDirectory() || current.isSymbolicLink()) throw new Error("Invalid helper directory");
}
function digestPe(fd: number, size: number): string {
  if (size < 256) throw new Error("Invalid PE");
  const dos = Buffer.alloc(64);
  exactRead(fd, dos, 0);
  const peOffset = dos.readUInt32LE(60);
  if (dos.readUInt16LE(0) !== 0x5a4d || peOffset < 64 || peOffset + 26 > size) throw new Error("Invalid PE");
  const pe = Buffer.alloc(26);
  exactRead(fd, pe, peOffset);
  if (pe.readUInt32LE(0) !== 0x4550 || pe.readUInt16LE(4) !== 0x8664
    || pe.readUInt16LE(20) < 2 || pe.readUInt16LE(24) !== 0x20b) throw new Error("Invalid x64 PE");
  const hash = createHash("sha256");
  for (let pos = 0; pos < size;) {
    const data = Buffer.alloc(Math.min(64 * 1024, size - pos));
    exactRead(fd, data, pos);
    hash.update(data);
    pos += data.length;
  }
  return hash.digest("hex");
}
function verifiedExecutable(location: TerminalHelperLocation): string | null {
  try {
    const root = location.isPackaged ? location.resourcesDirectory : location.appPath;
    if (!path.isAbsolute(root)) return null;
    const parts = location.isPackaged ? ["bin"] : ["native", "target", "release"];
    let directory = path.resolve(root);
    validateDirectory(directory);
    for (const part of parts) {
      directory = path.join(directory, part);
      validateDirectory(directory);
    }
    const manifest = checkedFile(path.join(directory, MANIFEST), MANIFEST_MAX, (fd, size) => {
      const data = Buffer.alloc(size);
      exactRead(fd, data, 0);
      return manifestRecord(data);
    });
    if (!manifest) return null;
    const executable = path.join(directory, EXE);
    const valid = checkedFile(executable, EXE_MAX, (fd, size) => size === manifest.size && digestPe(fd, size) === manifest.sha256);
    validateDirectory(directory);
    // Install-directory trust is an installation boundary, not a defence
    // against an OS-level attacker able to replace this executable and manifest.
    return valid ? executable : null;
  } catch { return null; }
}

function connect(child: ChildProcess, callbacks: NativeTerminalCallbacks): NativeTerminalConnection {
  const control = child.stdin;
  const output = child.stdout;
  const input = child.stdio?.[3] as Writable | null | undefined;
  let inputClosed = false, controlClosed = false, childClosed = false, errorNotified = false;
  function failure(): void {
    if (childClosed || errorNotified) return;
    errorNotified = true;
    callbacks.onFailure();
  }
  child.on("error", failure);
  if (!control || !output || !input || typeof input.write !== "function" || typeof input.destroy !== "function") {
    // A process attempt already happened. Never return pre-launch unavailable.
    try { control?.destroy(); output?.destroy(); input?.destroy(); child.kill(); }
    catch { /* Caller treats the process state as unknown. */ }
    throw new Error("Missing private terminal streams");
  }
  child.once("close", (code, signal) => {
    childClosed = true;
    callbacks.onClosed(typeof code === "number" ? code : null, typeof signal === "string" ? signal : null);
  });
  control.on("error", () => { if (!controlClosed) failure(); });
  input.on("error", () => { if (!inputClosed) failure(); });
  (output as Readable).on("error", failure);
  output.on("data", (data: Buffer) => callbacks.onBytes(data));
  function enqueue(stream: Writable, closed: boolean, frame: Buffer, limit: number): boolean {
    if (closed || childClosed || stream.destroyed || !stream.writable || frame.length > limit
      || stream.writableLength + frame.length > limit) return false;
    stream.write(frame); // false indicates backpressure, not rejection.
    return true;
  }
  return {
    control(frame) {
      return frame[0] !== NativeTerminalFrame.Input && enqueue(control, controlClosed, frame, CONTROL_MAX);
    },
    input(frame) {
      return frame[0] === NativeTerminalFrame.Input && enqueue(input, inputClosed, frame, INPUT_MAX);
    },
    discardInput() { if (!inputClosed) { inputClosed = true; input.destroy(); } },
    closeControl() { if (!controlClosed) { controlClosed = true; control.end(); } },
    terminate() { if (!childClosed) child.kill(); },
  };
}

/** Only a verified Windows 11 x64 helper; no cmd.exe/PowerShell fallback, no
 * executable search, no elevation, and no generic process API to the renderer.
 * The helper itself enforces non-elevated token and actual owned native Jobs. */
export function createVerifiedTerminalLauncher(location: TerminalHelperLocation, deps: LauncherDependencies = {}): NativeTerminalDependencies["launch"] {
  return callbacks => {
    const platform = deps.platform ?? process.platform, arch = deps.arch ?? process.arch;
    const build = /^10\.0\.(\d+)$/.exec(deps.release ?? os.release());
    if (platform !== "win32" || arch !== "x64" || !build || Number(build[1]) < 22000) return null;
    const executable = verifiedExecutable(location);
    if (!executable) return null;
    // Verify before spawn. A throw during/after spawn is intentionally NOT null.
    const invoke = deps.spawn ?? spawn;
    const child = invoke(executable, [], {
      cwd: path.dirname(executable), shell: false, windowsHide: true,
      env: buildMinimalHelperEnv(deps.env ?? process.env, "win32"),
      stdio: ["pipe", "pipe", "ignore", "pipe"],
    });
    return connect(child, callbacks);
  };
}

export function createWindowsTerminalTransportFactory(location: TerminalHelperLocation): (options: TerminalTransportOptions) => TerminalTransport {
  const launch = createVerifiedTerminalLauncher(location);
  return options => createNativeTerminalTransport(options, { launch });
}
