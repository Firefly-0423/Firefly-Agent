// 受信任辅助进程（firefly-command-host.exe）的宿主侧：核对产物与固定源码提交、原生能力探测、
// 启动并包装成 HelperChannel，再把 Windows 严格执行串起来（策略 → 能力 → 解释器 → 客户端）。
// 开发版只由探针脚本调用；生产 shell 派发不引用本模块。设计见 docs/design/command-sandbox.md。
import { spawn as nodeSpawn, execFile as nodeExecFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { COMMAND_SANDBOX_PROTOCOL_VERSION, type RunRequestFrame, type ProcessIdentity } from "./protocol";
import { COMMAND_SANDBOX_POLICY_VERSION, type SandboxRootIdentity } from "./policy";
import { deriveCommandSandboxPolicy, type CommandSandboxRefusalCode, type CommandSandboxRequest, type SandboxProfile, type SandboxHostFacts, type SandboxProtectedPaths } from "./policy";
import { CommandSandboxClient, checkPriorExecution, type CommandRunResult, type ClientReceipts, type ExecutionPermit, type HelperChannel } from "./client";
import {
  buildInterpreterArgv, evaluateMxcProbe, selectRestrictedInterpreter,
  type InterpreterChoice, type InterpreterRefusalCode, type MxcProbeReport, type WindowsBackendRefusalCode,
} from "./windows";

export const MXC_REPOSITORY = "https://github.com/microsoft/mxc.git";
/** 固定的 MXC 源码提交；构建脚本、清单与本常量必须一致。 */
export const MXC_COMMIT = "28fbad40e17415c3c08eed8a4bbba0aac48725f5";
export const HELPER_FILE = "firefly-command-host.exe";
export const MXC_LIBRARY_FILE = "mxc_ffi.dll";
export const MANIFEST_FILE = "command-sandbox-manifest.json";
export const MANIFEST_SCHEMA = 1;

export type HelperArtifactCode =
  | "helper-manifest-missing" | "helper-manifest-invalid" | "helper-pin-mismatch"
  | "helper-artifact-missing" | "helper-artifact-mismatch";

export class MxcHostError extends Error {
  constructor(readonly code: HelperArtifactCode | "helper-spawn-failed", message: string) { super(message); this.name = "MxcHostError"; }
}

export interface HelperArtifacts { helperPath: string; libraryPath: string; mxcCommit: string }

const sha256 = (file: string): string => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 核对暂存目录：清单的源码提交与仓库必须等于固定值，且辅助程序与 DLL 的大小和 SHA-256 与清单一致。
 * 这里只证明“和构建时一样”；清单本身的签名与认证属于打包步骤。
 */
export function verifyHelperArtifacts(directory: string): HelperArtifacts {
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFileSync(path.join(directory, MANIFEST_FILE), "utf8")); }
  catch (error) {
    throw new MxcHostError((error as NodeJS.ErrnoException).code === "ENOENT" ? "helper-manifest-missing" : "helper-manifest-invalid", "无法读取辅助程序清单");
  }
  if (!isRecord(manifest) || manifest.schema !== MANIFEST_SCHEMA || !isRecord(manifest.mxc) || !Array.isArray(manifest.artifacts)) {
    throw new MxcHostError("helper-manifest-invalid", "辅助程序清单格式不符");
  }
  if (manifest.mxc.commit !== MXC_COMMIT || manifest.mxc.repository !== MXC_REPOSITORY) {
    throw new MxcHostError("helper-pin-mismatch", "清单记录的 MXC 来源不是固定的提交");
  }
  for (const name of [HELPER_FILE, MXC_LIBRARY_FILE]) {
    const entry = manifest.artifacts.find((item): item is Record<string, unknown> => isRecord(item) && item.name === name);
    if (!entry || typeof entry.sha256 !== "string" || typeof entry.size !== "number") throw new MxcHostError("helper-manifest-invalid", `清单缺少 ${name}`);
    const file = path.join(directory, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { throw new MxcHostError("helper-artifact-missing", `缺少 ${name}`); }
    if (!stat.isFile()) throw new MxcHostError("helper-artifact-missing", `${name} 不是文件`);
    if (stat.size !== entry.size || sha256(file) !== entry.sha256) throw new MxcHostError("helper-artifact-mismatch", `${name} 与清单不符`);
  }
  return { helperPath: path.join(directory, HELPER_FILE), libraryPath: path.join(directory, MXC_LIBRARY_FILE), mxcCommit: manifest.mxc.commit };
}

export type SpawnProcess = (file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: true; stdio: ["pipe", "pipe", "ignore"] }) => ChildProcess;
export type ExecFileProcess = (file: string, args: readonly string[], options: { timeout: number; windowsHide: true; maxBuffer: number; env: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string) => void) => unknown;

/** 辅助进程的环境是显式白名单：不继承 Electron 主进程的环境变量。 */
export function helperEnvironment(host: SandboxHostFacts): NodeJS.ProcessEnv {
  return {
    SystemRoot: host.systemRoot, windir: host.systemRoot,
    PATH: `${host.systemRoot}\\System32;${host.systemRoot}`,
  };
}

const TERMINATE_GRACE_MS = 3000;

/** 把子进程包装成 HelperChannel：stdout 就是协议帧，stderr 丢弃，stdin 关闭即 EOF。 */
export function openHelperChannel(artifacts: HelperArtifacts, host: SandboxHostFacts, spawnProcess: SpawnProcess = nodeSpawn as unknown as SpawnProcess): HelperChannel {
  const child = spawnProcess(artifacts.helperPath, [], { cwd: path.dirname(artifacts.helperPath), env: helperEnvironment(host), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  if (!child.stdin || !child.stdout) throw new MxcHostError("helper-spawn-failed", "辅助进程没有标准输入输出");
  const dataListeners: Array<(chunk: string | Uint8Array) => void> = [];
  const closeListeners: Array<() => void> = [];
  let closed = false;
  const notifyClose = (): void => { if (closed) return; closed = true; for (const listener of closeListeners) listener(); };
  child.stdout.on("data", (chunk: Buffer) => { for (const listener of dataListeners) listener(chunk); });
  child.on("close", notifyClose);
  child.on("error", notifyClose);
  child.stdin.on("error", () => { /* 写入失败由 send 的调用方和 EOF 处理 */ });
  return {
    send: (data) => { if (closed || !child.stdin?.writable) throw new Error("helper channel closed"); child.stdin.write(data); },
    onData: (listener) => { dataListeners.push(listener); },
    onClose: (listener) => { closeListeners.push(listener); },
    terminate: () => {
      try { child.stdin?.end(); } catch { /* 已关闭 */ }
      if (closed) return;
      // 辅助进程见到 EOF 会停止工作负载并清理；超时仍未退出才强制结束辅助进程本身。
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, TERMINATE_GRACE_MS);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    },
  };
}

/** 一次有界恢复调用；收到完整恢复帧并确认进程成功退出后才返回。 */
export function recoverHelperScratch(artifacts: HelperArtifacts, host: SandboxHostFacts, frame: RunRequestFrame & { recoverIdentities: ProcessIdentity[] }, spawnProcess: SpawnProcess = nodeSpawn as unknown as SpawnProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(artifacts.helperPath, ["--recover-scratch"], { cwd: path.dirname(artifacts.helperPath), env: helperEnvironment(host), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let output = ""; let failed = false;
    const fail = (error: Error): void => { failed = true; clearTimeout(timer); try { child.kill(); } catch { /* already dead */ } reject(error); };
    const timer = setTimeout(() => fail(new Error("recovery-timeout")), 10_000);
    child.on("error", fail);
    child.stdin?.on("error", fail);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (Buffer.byteLength(output) > 256 * 1024) fail(new Error("recovery-frame-too-large"));
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (failed) return;
      try {
        const lines = output.split(/\r?\n/);
        if (code !== 0 || lines.length !== 2 || lines[1] !== "") throw new Error("recovery-failed");
        const result: unknown = JSON.parse(lines[0]);
        if (!isRecord(result) || result.v !== 2 || result.type !== "scratch-recovered" || result.executionId !== frame.executionId || typeof result.removed !== "boolean") throw new Error("recovery-invalid-frame");
        resolve();
      } catch (error) { reject(error); }
    });
    if (!child.stdin || !child.stdout) { fail(new Error("recovery-pipes-missing")); return; }
    child.stdin.end(`${JSON.stringify(frame)}\n`);
  });
}

/** 运行 `firefly-command-host --probe`：带超时，输出必须是单个 JSON 对象。 */
export function probeHelper(artifacts: HelperArtifacts, host: SandboxHostFacts, exec: ExecFileProcess = nodeExecFile as unknown as ExecFileProcess, timeoutMs = 10_000): Promise<MxcProbeReport> {
  return new Promise((resolve) => {
    exec(artifacts.helperPath, ["--probe"], { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024, env: helperEnvironment(host) }, (error, stdout) => {
      if (error) { resolve({ ok: false, error: `probe process failed: ${error.message}` }); return; }
      try {
        const parsed: unknown = JSON.parse(stdout.trim());
        if (!isRecord(parsed) || parsed.type !== "probe" || typeof parsed.ok !== "boolean") { resolve({ ok: false, error: "probe output is not a probe object" }); return; }
        resolve({
          ok: parsed.ok,
          v: parsed.v, policyVersion: parsed.policyVersion, rootBindingVersion: parsed.rootBindingVersion, rootBindingMxcCompatible: parsed.rootBindingMxcCompatible, windowsBuild: parsed.windowsBuild,
          ...(typeof parsed.mxcVersion === "string" ? { mxcVersion: parsed.mxcVersion } : {}),
          ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
          ...(parsed.probe !== undefined ? { probe: parsed.probe } : {}),
        });
      } catch { resolve({ ok: false, error: "probe output is not JSON" }); }
    });
  });
}

/** Helper reports the current registry build; Main independently checks the on-disk record and bytes. */
function acceptedInterpreter(directory: string, report: MxcProbeReport, host: SandboxHostFacts, kind: string): boolean {
  try {
    const record: unknown = JSON.parse(fs.readFileSync(path.join(directory, "unattended-acceptance.json"), "utf8"));
    if (!isRecord(record) || record.schema !== 1 || record.mxcCommit !== MXC_COMMIT || record.policyVersion !== COMMAND_SANDBOX_POLICY_VERSION || record.rootBindingVersion !== 1
      || typeof record.timestamp !== "string" || !Number.isFinite(Date.parse(record.timestamp))
      || typeof report.windowsBuild !== "string" || !/^10\.0\.\d+\.\d+$/.test(report.windowsBuild)
      || Number(report.windowsBuild.split(".")[2]) !== host.windowsBuild || record.windowsBuild !== report.windowsBuild
      || !isRecord(record.artifacts) || !isRecord(record.interpreters)) return false;
    for (const required of ["cmd", "powershell5"]) if (!isRecord(record.interpreters[required]) || record.interpreters[required].status !== "qualified") return false;
    if (!isRecord(record.interpreters.powershell7) || !["qualified", "skipped"].includes(String(record.interpreters.powershell7.status))) return false;
    for (const name of [HELPER_FILE, MXC_LIBRARY_FILE]) if (record.artifacts[name] !== sha256(path.join(directory, name))) return false;
    return isRecord(record.interpreters[kind]) && record.interpreters[kind].status === "qualified";
  } catch { return false; }
}

export type WindowsSandboxRefusalCode = CommandSandboxRefusalCode | HelperArtifactCode | WindowsBackendRefusalCode | InterpreterRefusalCode | "command-invalid" | "helper-binding-unavailable" | "launch-recheck-required";

export interface WindowsCommandSandboxOptions {
  /** 暂存目录：含辅助程序、mxc_ffi.dll 与清单。 */
  artifactsDirectory: string;
  host: SandboxHostFacts;
  protectedPaths: SandboxProtectedPaths;
  receipts: ClientReceipts;
  fileExists?: (file: string) => boolean;
  spawnProcess?: SpawnProcess;
  exec?: ExecFileProcess;
  maxOutputBytes?: number;
  stopGraceMs?: number;
  maxQueued?: number;
}

export interface WindowsRunInput {
  workspaceIdentity?: SandboxRootIdentity;
  recheckBeforeLaunch?: () => string | undefined;
  profile: SandboxProfile;
  workspaceRoot: string;
  cwd?: string;
  executionId: string;
  command: string;
  interpreter?: InterpreterChoice;
  timeoutMs: number;
  signal?: AbortSignal;
  /** 拒绝发生在放行任何用户代码之前，此时许可会被释放。 */
  permit: ExecutionPermit;
}

export type WindowsRunResult =
  | { ok: false; code: WindowsSandboxRefusalCode; detail: string }
  | { ok: true; result: CommandRunResult };

export interface WindowsCommandSandbox {
  /** 核对产物并做原生能力探测。 */
  checkReady(profile?: SandboxProfile, interpreter?: InterpreterChoice): Promise<{ ok: true; mxcVersion: string } | { ok: false; code: WindowsSandboxRefusalCode; detail: string }>;
  run(input: WindowsRunInput): Promise<WindowsRunResult>;
}

/** 每次运行前都重新核对产物与能力，不缓存：产物被替换或能力变化时立即拒绝。 */
export function createWindowsCommandSandbox(options: WindowsCommandSandboxOptions): WindowsCommandSandbox {
  const exists = options.fileExists ?? ((file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  let current: { artifacts: HelperArtifacts; client: CommandSandboxClient } | undefined;
  const clientFor = (artifacts: HelperArtifacts): CommandSandboxClient => {
    if (current && current.artifacts.helperPath === artifacts.helperPath) return current.client;
    const artifactHashes = { helper: sha256(artifacts.helperPath), library: sha256(artifacts.libraryPath) };
    const client = new CommandSandboxClient({
      spawnHelper: () => openHelperChannel(artifacts, options.host, options.spawnProcess),
      receipts: options.receipts,
      recoverScratch: async frame => {
        const verified = verifyHelperArtifacts(options.artifactsDirectory);
        if (sha256(verified.helperPath) !== artifactHashes.helper || sha256(verified.libraryPath) !== artifactHashes.library) throw new Error("recovery-artifacts-changed");
        await recoverHelperScratch(verified, options.host, frame, options.spawnProcess);
      },
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      ...(options.maxQueued !== undefined ? { maxQueued: options.maxQueued } : {}),
    });
    current = { artifacts, client };
    return client;
  };
  const ready = async (binding = false, interpreter = "cmd"): Promise<{ ok: true; artifacts: HelperArtifacts; mxcVersion: string } | { ok: false; code: WindowsSandboxRefusalCode; detail: string }> => {
    let artifacts: HelperArtifacts;
    try { artifacts = verifyHelperArtifacts(options.artifactsDirectory); }
    catch (error) {
      if (error instanceof MxcHostError && error.code !== "helper-spawn-failed") return { ok: false, code: error.code, detail: error.message };
      throw error;
    }
    const report = await probeHelper(artifacts, options.host, options.exec);
    if (binding && (report.v !== COMMAND_SANDBOX_PROTOCOL_VERSION || report.policyVersion !== COMMAND_SANDBOX_POLICY_VERSION || report.rootBindingVersion !== 1 || report.rootBindingMxcCompatible !== true || !acceptedInterpreter(options.artifactsDirectory, report, options.host, interpreter))) return { ok: false, code: "helper-binding-unavailable", detail: "Helper root binding version/compatibility unavailable" };
    const capability = evaluateMxcProbe(report);
    if (!capability.ok) return capability;
    return { ok: true, artifacts, mxcVersion: capability.mxcVersion };
  };
  return {
    async checkReady(profile, interpreter = "cmd") {
      const selection = selectRestrictedInterpreter({ host: options.host, choice: interpreter, exists });
      if (profile?.kind === "unattended-workspace" && !selection.ok) return selection;
      const result = await ready(profile?.kind === "unattended-workspace", selection.ok ? selection.interpreter.kind : "cmd");
      return result.ok ? { ok: true, mxcVersion: result.mxcVersion } : result;
    },
    async run(input) {
      // 早期拒绝也要先核对同一 executionId 的旧回执：旧执行状态不明时保留许可并报告 unknown，不能因为本次请求无效就归还。
      // 无法寻址回执的 executionId 不可能有旧回执，直接释放。
      const refuse = (code: WindowsSandboxRefusalCode, detail: string): WindowsRunResult => {
        if (code !== "invalid-execution-id") {
          const prior = checkPriorExecution(options.receipts, input.executionId, input.permit);
          if (prior) return prior.permitReleased ? { ok: false, code, detail } : { ok: true, result: prior };
        }
        input.permit.release();
        return { ok: false, code, detail };
      };
      const selection = selectRestrictedInterpreter({ host: options.host, choice: input.interpreter ?? "auto", exists });
      if (!selection.ok) return refuse(selection.code, selection.detail);
      const argv = buildInterpreterArgv(selection.interpreter.kind, input.command);
      if (!argv.ok) return refuse(argv.code, argv.detail);
      const request: CommandSandboxRequest = {
        profile: input.profile, host: options.host, workspaceRoot: input.workspaceRoot,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        executionId: input.executionId,
        runtimeReadOnlyPaths: selection.interpreter.runtimeReadOnlyPaths,
        interpreter: { kind: selection.interpreter.kind, executable: selection.interpreter.executable },
        protectedPaths: options.protectedPaths,
      };
      const decision = deriveCommandSandboxPolicy(request);
      if (!decision.ok) return refuse(decision.code, decision.detail);
      const binding = input.profile.kind === "unattended-workspace";
      if (binding && !input.recheckBeforeLaunch) return refuse("launch-recheck-required", "Launch recheck callback required");
      const backend = await ready(binding, selection.interpreter.kind);
      if (!backend.ok) return refuse(backend.code, backend.detail);
      const result = await clientFor(backend.artifacts).run({ policy: decision.policy, argv: argv.argv,
        preflight: async () => { const result = await ready(binding, selection.interpreter.kind); return result.ok ? undefined : result.code; },
        ...(input.recheckBeforeLaunch ? { recheckBeforeLaunch: input.recheckBeforeLaunch } : {}), timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}), permit: input.permit });
      return { ok: true, result };
    },
  };
}
