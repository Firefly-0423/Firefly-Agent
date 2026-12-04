// 命令沙箱辅助进程的线协议：换行分隔的 JSON 帧，严格校验，长度有界。
// 只有受信任的辅助进程帧可以证明策略拒绝；工作负载的 stdout/stderr 文本永远只是诊断数据。
// 设计见 docs/design/command-sandbox.md。
import { StringDecoder } from "node:string_decoder";
import type { CommandSandboxPolicy, SandboxInterpreterKind } from "./policy";

export const COMMAND_SANDBOX_PROTOCOL_VERSION = 2;
export const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;

export type ProtocolErrorCode =
  | "frame-malformed" | "frame-too-large" | "protocol-version-unsupported"
  | "frame-type-unknown" | "frame-invalid" | "execution-id-mismatch"
  | "frame-out-of-order" | "output-sequence-invalid";

export class ProtocolError extends Error {
  constructor(readonly code: ProtocolErrorCode, message: string) { super(message); this.name = "ProtocolError"; }
}

/** 辅助进程在启动工作负载后观察到的操作系统身份，用于重启后核对收据。 */
export interface ProcessIdentity { pid: number; startTime: string; bootId?: string }

export type DenialCoverage = "unavailable" | "trusted";
export type HelperErrorPhase = "setup" | "launch" | "runtime" | "cleanup";
export type HelperErrorCode =
  | "workspace-root-missing" | "workspace-root-mismatch" | "workspace-root-redirected" | "cwd-outside-workspace" | "cwd-redirected" | "cwd-missing" | "root-binding-unavailable"
  | "invalid-request" | "policy-version-unsupported" | "backend-unavailable"
  | "launch-failed" | "cleanup-failed" | "internal";
export type DenialCategory = "filesystem" | "network" | "process";
export type StopReason = "timeout" | "cancelled";

export interface RunRequestFrame {
  v: number; type: "run"; executionId: string;
  policy: CommandSandboxPolicy;
  interpreter: { kind: SandboxInterpreterKind; executable: string };
  argv: readonly string[];
}
export interface StopRequestFrame { v: number; type: "stop"; executionId: string; reason: StopReason }
export type HostFrame = RunRequestFrame | StopRequestFrame;

interface FrameBase { v: number; executionId: string }
export type HelperFrame =
  | (FrameBase & { type: "started"; identity: ProcessIdentity; denialCoverage: DenialCoverage })
  | (FrameBase & { type: "output"; stream: "stdout" | "stderr"; seq: number; data: Buffer })
  /** output 帧的 dataBase64 是工作负载写出的原始字节（标准 base64，规范填充）；解码留给宿主按流处理。 */
  /** 辅助进程在原生每流上限处丢弃了字节；每个流最多一次，出现在 exit 之前。 */
  | (FrameBase & { type: "output-truncated"; stream: "stdout" | "stderr" })
  | (FrameBase & { type: "denial"; category: DenialCategory })
  | (FrameBase & { type: "exit"; code: number | null; signal: string | null })
  | (FrameBase & { type: "cleanup"; verified: boolean })
  | (FrameBase & { type: "error"; code: HelperErrorCode; phase: HelperErrorPhase; launched: boolean; message: string });

const HELPER_ERROR_CODES: readonly string[] = ["workspace-root-missing", "workspace-root-mismatch", "workspace-root-redirected", "cwd-outside-workspace", "cwd-redirected", "cwd-missing", "root-binding-unavailable", "invalid-request", "policy-version-unsupported", "backend-unavailable", "launch-failed", "cleanup-failed", "internal"];
const HELPER_ERROR_PHASES: readonly string[] = ["setup", "launch", "runtime", "cleanup"];
const DENIAL_CATEGORIES: readonly string[] = ["filesystem", "network", "process"];

const BASE64_CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (detail: string): never => { throw new ProtocolError("frame-invalid", detail); };
const str = (value: unknown, field: string): string => (typeof value === "string" ? value : invalid(`字段 ${field} 必须是字符串`));
const int = (value: unknown, field: string): number => (typeof value === "number" && Number.isInteger(value) ? value : invalid(`字段 ${field} 必须是整数`));
const bool = (value: unknown, field: string): boolean => (typeof value === "boolean" ? value : invalid(`字段 ${field} 必须是布尔值`));

function parseBase64(value: unknown, field: string): Buffer {
  const text = str(value, field);
  if (!BASE64_CANONICAL.test(text)) invalid(`字段 ${field} 必须是规范的 base64`);
  return Buffer.from(text, "base64");
}

function parseIdentity(value: unknown): ProcessIdentity {
  if (!isRecord(value)) return invalid("identity 必须是对象");
  const pid = int(value.pid, "identity.pid");
  if (pid <= 0) invalid("identity.pid 必须为正数");
  const startTime = str(value.startTime, "identity.startTime");
  if (startTime.length === 0) invalid("identity.startTime 不能为空");
  if (value.bootId !== undefined) return { pid, startTime, bootId: str(value.bootId, "identity.bootId") };
  return { pid, startTime };
}

/** 解析并严格校验辅助进程发来的一行 JSON；字段类型错误、未知帧类型和版本不符都会抛出 ProtocolError。 */
export function parseHelperFrame(line: string): HelperFrame {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { throw new ProtocolError("frame-malformed", "帧不是合法 JSON"); }
  if (!isRecord(raw)) throw new ProtocolError("frame-malformed", "帧必须是 JSON 对象");
  if (raw.v !== COMMAND_SANDBOX_PROTOCOL_VERSION) throw new ProtocolError("protocol-version-unsupported", `不支持的协议版本：${String(raw.v)}`);
  const base = { v: COMMAND_SANDBOX_PROTOCOL_VERSION, executionId: str(raw.executionId, "executionId") };
  switch (raw.type) {
    case "started": {
      const coverage = raw.denialCoverage;
      if (coverage !== "unavailable" && coverage !== "trusted") invalid("denialCoverage 取值无效");
      return { ...base, type: "started", identity: parseIdentity(raw.identity), denialCoverage: coverage as DenialCoverage };
    }
    case "output": {
      if (raw.stream !== "stdout" && raw.stream !== "stderr") invalid("stream 取值无效");
      const seq = int(raw.seq, "seq");
      if (seq < 0) invalid("seq 不能为负");
      return { ...base, type: "output", stream: raw.stream as "stdout" | "stderr", seq, data: parseBase64(raw.dataBase64, "dataBase64") };
    }
    case "output-truncated": {
      if (raw.stream !== "stdout" && raw.stream !== "stderr") invalid("stream 取值无效");
      return { ...base, type: "output-truncated", stream: raw.stream as "stdout" | "stderr" };
    }
    case "denial": {
      const category = str(raw.category, "category");
      if (!DENIAL_CATEGORIES.includes(category)) invalid("denial.category 取值无效");
      return { ...base, type: "denial", category: category as DenialCategory };
    }
    case "exit": {
      if (raw.code !== null) int(raw.code, "code");
      if (raw.signal !== null) str(raw.signal, "signal");
      return { ...base, type: "exit", code: raw.code as number | null, signal: raw.signal as string | null };
    }
    case "cleanup": return { ...base, type: "cleanup", verified: bool(raw.verified, "verified") };
    case "error": {
      const code = str(raw.code, "code");
      const phase = str(raw.phase, "phase");
      if (!HELPER_ERROR_CODES.includes(code)) invalid("error.code 不在稳定代码表内");
      if (!HELPER_ERROR_PHASES.includes(phase)) invalid("error.phase 取值无效");
      return { ...base, type: "error", code: code as HelperErrorCode, phase: phase as HelperErrorPhase, launched: bool(raw.launched, "launched"), message: str(raw.message, "message") };
    }
    default: throw new ProtocolError("frame-type-unknown", `未知帧类型：${String(raw.type)}`);
  }
}

export function encodeHostFrame(frame: HostFrame): string { return `${JSON.stringify(frame)}\n`; }

/** 按换行切帧的有界解码器：未完成的行超过上限即报错，不会无限累积。 */
export class HelperFrameDecoder {
  private pending = "";
  private readonly text = new StringDecoder("utf8");
  constructor(private readonly maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {}
  push(chunk: string | Uint8Array): HelperFrame[] {
    this.pending += typeof chunk === "string" ? chunk : this.text.write(Buffer.from(chunk));
    const frames: HelperFrame[] = [];
    let index = this.pending.indexOf("\n");
    while (index >= 0) {
      const line = this.pending.slice(0, index);
      this.pending = this.pending.slice(index + 1);
      if (Buffer.byteLength(line) > this.maxFrameBytes) throw new ProtocolError("frame-too-large", "帧超过长度上限");
      frames.push(parseHelperFrame(line));
      index = this.pending.indexOf("\n");
    }
    if (Buffer.byteLength(this.pending) > this.maxFrameBytes) throw new ProtocolError("frame-too-large", "未完成的帧超过长度上限");
    return frames;
  }
  /** 通道关闭时是否还有半截帧。 */
  get hasPartialFrame(): boolean { return this.pending.length > 0; }
}

export type OutcomeKind = "completed" | "command-failure" | "policy-denial" | "infrastructure-failure" | "unknown";
export type OutcomeEffect = "not_applied" | "applied" | "unknown";
export type OutcomeStopReason = "exited" | StopReason;
export type OutcomeCleanup = "verified" | "verified-by-recovery" | "unverified";

export interface CommandOutcome {
  kind: OutcomeKind;
  effect: OutcomeEffect;
  stopReason: OutcomeStopReason;
  exitCode: number | null;
  signal: string | null;
  cleanup: OutcomeCleanup;
  /** 拒绝检测的覆盖范围；与 containmentReady 是两回事。 */
  denialCoverage: DenialCoverage;
  /** 基础设施失败、未知结果的稳定代码。 */
  code?: string;
  phase?: HelperErrorPhase;
  denialCategory?: DenialCategory;
}

/** 一次执行中积累的、只来自可信帧与宿主自身观察的证据。 */
export interface OutcomeEvidence {
  requestSent: boolean;
  started: boolean;
  exit?: { code: number | null; signal: string | null };
  cleanupVerified?: boolean;
  denialCategory?: DenialCategory;
  denialCoverage: DenialCoverage;
  stopReason: OutcomeStopReason;
  helperError?: { code: HelperErrorCode; phase: HelperErrorPhase; launched: boolean };
  /** 宿主侧的失败代码：协议违规、辅助进程 EOF、停止超时等。出现即无法证明结果。 */
  hostFailure?: string;
}

/** 把证据归类为结果。拒绝只能来自受信任的 denial 帧，输出文本不参与判断。 */
export function classifyOutcome(evidence: OutcomeEvidence): CommandOutcome {
  const common = {
    stopReason: evidence.stopReason,
    exitCode: evidence.exit?.code ?? null,
    signal: evidence.exit?.signal ?? null,
    denialCoverage: evidence.denialCoverage,
  };
  const cleanup: OutcomeCleanup = evidence.cleanupVerified === true ? "verified" : "unverified";
  const withDenial = evidence.denialCategory ? { denialCategory: evidence.denialCategory } : {};
  const error = evidence.helperError;
  if (error && !error.launched && !evidence.started) {
    // 可信的启动前拒绝或失败：没有用户代码被放行。
    if (evidence.denialCategory) return { ...common, kind: "policy-denial", effect: "not_applied", cleanup: "verified", ...withDenial };
    return { ...common, kind: "infrastructure-failure", effect: "not_applied", cleanup: "verified", code: error.code, phase: error.phase };
  }
  if (evidence.hostFailure) {
    return { ...common, kind: "unknown", effect: evidence.requestSent ? "unknown" : "not_applied", cleanup, code: evidence.hostFailure, ...withDenial };
  }
  if (error) {
    return { ...common, kind: "infrastructure-failure", effect: "unknown", cleanup, code: error.code, phase: error.phase, ...withDenial };
  }
  if (!evidence.started || !evidence.exit || evidence.cleanupVerified !== true) {
    return { ...common, kind: "unknown", effect: "unknown", cleanup, code: "terminal-evidence-incomplete", ...withDenial };
  }
  if (evidence.denialCategory) return { ...common, kind: "policy-denial", effect: "applied", cleanup, ...withDenial };
  const clean = evidence.stopReason === "exited" && evidence.exit.code === 0 && evidence.exit.signal === null;
  return { ...common, kind: clean ? "completed" : "command-failure", effect: "applied", cleanup };
}
