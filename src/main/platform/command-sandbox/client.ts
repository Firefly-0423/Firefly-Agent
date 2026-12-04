// 命令沙箱客户端：与受信任辅助进程通信，一次只执行一条受限命令。
// 许可（permit）只在终态收据落盘且清理已验证之后才释放；任何拿不准的情况都按 unknown 处理，绝不重放。
// 本步骤没有真实辅助进程：通过 HelperChannel 注入，测试用替身。生产 shell 派发不经过这里。
import { decodeShellOutputBytes, decodeTruncatedShellOutputBytes } from "../../base/utils/shell-output-decoding";
import {
  COMMAND_SANDBOX_PROTOCOL_VERSION, DEFAULT_MAX_FRAME_BYTES, HelperFrameDecoder, ProtocolError, classifyOutcome, encodeHostFrame,
  type CommandOutcome, type DenialCategory, type DenialCoverage, type HelperFrame, type OutcomeEvidence, type OutcomeStopReason, type StopReason, type ProcessIdentity, type RunRequestFrame,
} from "./protocol";
import { COMMAND_SANDBOX_POLICY_VERSION, validRootIdentity, type CommandSandboxPolicy } from "./policy";
import type { ReceiptStore } from "./receipts";

/** 与辅助进程之间的双向字节通道。真实实现包装子进程的 stdio；EOF 即 onClose。 */
export interface HelperChannel {
  send(data: string): void;
  onData(listener: (chunk: string | Uint8Array) => void): void;
  onClose(listener: () => void): void;
  /** 关闭通道并终止辅助进程（辅助进程见控制通道 EOF 会自行停止工作负载）。 */
  terminate(): void;
}

/** 调用方持有的执行许可；客户端只在确认终态后调用 release。 */
export interface ExecutionPermit { release(): void }

export type ClientReceipts = Pick<ReceiptStore, "read" | "writeIntent" | "writeStarted" | "writeTerminal">;

export interface CommandSandboxClientOptions {
  spawnHelper: (info: { executionId: string }) => HelperChannel;
  receipts: ClientReceipts;
  /** 仅在收到 started 且 helper 已退出、没有已验证清理时调用；成功只证明清理。 */
  recoverScratch?: (frame: RunRequestFrame & { recoverIdentities: ProcessIdentity[] }) => Promise<void>;
  recoveryTimeoutMs?: number;
  /** 每个输出流保留的最大字节数，超出部分丢弃并标记 truncated。 */
  maxOutputBytes?: number;
  maxFrameBytes?: number;
  /** 发出停止请求后等待辅助进程确认清理的时间。 */
  stopGraceMs?: number;
  /** 等待执行的队列上限，不含正在运行的那一条。 */
  maxQueued?: number;
}

export interface CommandRunInput {
  /** Repeat artifact/capability preflight after the serial queue. */
  preflight?: () => Promise<string | undefined>;
  /** Synchronous grant/permission check immediately before release. */
  recheckBeforeLaunch?: () => string | undefined;
  policy: CommandSandboxPolicy;
  argv: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  permit: ExecutionPermit;
}

export interface CommandRunResult {
  outcome: CommandOutcome;
  output: { stdout: string; stderr: string; truncated: boolean };
  /** 终态收据是否成功落盘。 */
  receiptPersisted: boolean;
  /** 许可是否已经释放；未释放时调用方必须继续持有（隔离该工作区）。 */
  permitReleased: boolean;
}

export class CommandSandboxQueueError extends Error {
  constructor(readonly code: "queue-full" | "cancelled-while-queued", message: string) { super(message); this.name = "CommandSandboxQueueError"; }
}

const DEFAULT_MAX_OUTPUT = 1024 * 1024;
const DEFAULT_STOP_GRACE_MS = 5000;
const DEFAULT_MAX_QUEUED = 8;

function refusalResult(permit: ExecutionPermit, code: string, effect: "not_applied" | "unknown", kind: "infrastructure-failure" | "unknown", phase: "setup" | undefined, cleanup: "verified" | "unverified"): CommandRunResult {
  const releasable = cleanup === "verified";
  if (releasable) permit.release();
  return {
    outcome: { kind, effect, stopReason: "exited", exitCode: null, signal: null, cleanup, denialCoverage: "unavailable", code, ...(phase ? { phase } : {}) },
    output: { stdout: "", stderr: "", truncated: false }, receiptPersisted: false, permitReleased: releasable,
  };
}

/**
 * 同一 executionId 已有回执或回执不可读时返回拒绝结果；旧执行状态不明时保留许可，仅在旧回执为已验证清理的终态时释放。
 * 没有旧执行时返回 null（不触碰许可）。所有在启动前拒绝请求的路径（含适配层的早期拒绝）都必须先经过这里。
 */
export function checkPriorExecution(receipts: Pick<ReceiptStore, "read">, executionId: string, permit: ExecutionPermit): CommandRunResult | null {
  let existing;
  try { existing = receipts.read(executionId); }
  catch { return refusalResult(permit, "receipt-persist-failed", "unknown", "unknown", undefined, "unverified"); }
  if (existing.state === "missing") return null;
  const cleanup = existing.state === "valid" && existing.receipt.phase === "terminal" && ["verified", "verified-by-recovery"].includes(existing.receipt.terminal?.cleanup ?? "")
    ? "verified" : "unverified";
  return refusalResult(permit, "execution-already-recorded", "unknown", "unknown", undefined, cleanup);
}

export class CommandSandboxClient {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  constructor(private readonly options: CommandSandboxClientOptions) {}

  /** 串行执行：同一时间只有一条受限命令，其余在有界队列中等待，等待中可取消。 */
  run(input: CommandRunInput): Promise<CommandRunResult> {
    const maxQueued = this.options.maxQueued ?? DEFAULT_MAX_QUEUED;
    // pending 含正在运行的那一条，所以等待者最多 maxQueued 个。
    if (this.pending > maxQueued) {
      // Nothing was launched for this request; return the permit unless the same executionId already has a receipt.
      const prior = this.checkPriorExecution(input);
      if (prior) return Promise.resolve(prior);
      input.permit.release();
      return Promise.reject(new CommandSandboxQueueError("queue-full", "沙箱命令等待队列已满"));
    }
    this.pending += 1;
    const result = this.tail.then(() => {
      if (input.signal?.aborted) {
        // 本次请求虽未启动，但同一 executionId 的旧执行可能仍在运行：先核对旧回执再决定能否归还许可。
        const prior = this.checkPriorExecution(input);
        if (prior) return prior;
        input.permit.release();
        throw new CommandSandboxQueueError("cancelled-while-queued", "命令在排队时被取消");
      }
      return this.execute(input);
    });
    this.tail = result.then(() => { this.pending -= 1; }, () => { this.pending -= 1; });
    return result;
  }

  private refuse(input: CommandRunInput, code: string, effect: "not_applied" | "unknown", kind: "infrastructure-failure" | "unknown", phase?: "setup"): CommandRunResult {
    return refusalResult(input.permit, code, effect, kind, phase, "verified");
  }

  private checkPriorExecution(input: CommandRunInput): CommandRunResult | null {
    return checkPriorExecution(this.options.receipts, input.policy.executionId, input.permit);
  }

  private async execute(input: CommandRunInput): Promise<CommandRunResult> {
    const { policy, argv } = input;
    const { receipts } = this.options;
    const refused = (code: string, effect: "not_applied" | "unknown", kind: "infrastructure-failure" | "unknown", phase?: "setup"): CommandRunResult =>
      this.refuse(input, code, effect, kind, phase);
    // 先核对旧执行；本次请求无效也不能证明旧进程已经退出。
    const prior = this.checkPriorExecution(input);
    if (prior) return prior;
    if (policy.profile === "unattended-workspace" && (!validRootIdentity(policy.workspace.identity) || !input.recheckBeforeLaunch)) return refused("workspace-identity-required", "not_applied", "infrastructure-failure", "setup");
    if (policy.version !== COMMAND_SANDBOX_POLICY_VERSION || policy.lane !== "strict" || policy.fallback !== "never"
      || !Array.isArray(argv) || argv.length === 0 || argv.some((entry) => typeof entry !== "string")
      || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
      return Promise.resolve(refused("invalid-request", "not_applied", "infrastructure-failure", "setup"));
    }
    try {
      const failure = await input.preflight?.();
      if (failure) return refused(failure, "not_applied", "infrastructure-failure", "setup");
    } catch { return refused("launch-preflight-failed", "not_applied", "infrastructure-failure", "setup"); }
    try { receipts.writeIntent(policy); }
    catch { return Promise.resolve(refused("receipt-persist-failed", "not_applied", "infrastructure-failure", "setup")); }
    return this.drive(input);
  }

  private drive(input: CommandRunInput): Promise<CommandRunResult> {
    const { policy, argv, permit } = input;
    const { receipts } = this.options;
    const maxOutput = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const graceMs = this.options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    const decoder = new HelperFrameDecoder(this.options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    const evidence: OutcomeEvidence = { requestSent: false, started: false, denialCoverage: "unavailable", stopReason: "exited" };
    const output = { stdout: "", stderr: "", truncated: false };
    const outputBytes = { stdout: 0, stderr: 0 };
    const outputParts: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
    const streamCapped = { stdout: false, stderr: false };
    let nextSeq = 0;
    const nativeTruncated = new Set<"stdout" | "stderr">();
    let receiptFailed = false;
    let stopRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let channel: HelperChannel | undefined;
    let startedIdentity: ProcessIdentity | undefined;
    let helperClosed = false;
    let awaitingClose = false;
    let recoveryAttempted = false;
    let recovered = false;
    let closeWaitExpired = false;

    return new Promise<CommandRunResult>((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        if (startedIdentity && this.options.recoverScratch && evidence.cleanupVerified !== true && !helperClosed && !closeWaitExpired) {
          if (!awaitingClose) {
            awaitingClose = true;
            clearTimeout(timer); clearTimeout(graceTimer);
            graceTimer = setTimeout(() => { closeWaitExpired = true; finish(); }, graceMs);
            try { channel?.terminate(); } catch { /* wait for close evidence */ }
          }
          return;
        }
        finished = true;
        clearTimeout(timer); clearTimeout(graceTimer);
        input.signal?.removeEventListener("abort", onAbort);
        try { channel?.terminate(); } catch { /* 辅助进程已经退出 */ }
        // 原始字节在这里一次性解码：多字节字符跨帧也不会被拆开；编码规则与传统 Shell 通道一致。
        for (const stream of ["stdout", "stderr"] as const) {
          const bytes = Buffer.concat(outputParts[stream]);
          output[stream] = streamCapped[stream] ? decodeTruncatedShellOutputBytes(bytes) : decodeShellOutputBytes(bytes);
        }
        let outcome = classifyOutcome(evidence);
        if (recovered) outcome = { ...outcome, kind: "unknown", effect: "unknown", cleanup: "verified-by-recovery", exitCode: null, signal: null };
        const downgrade = (): void => {
          outcome = { ...outcome, kind: "unknown", effect: evidence.requestSent ? "unknown" : outcome.effect, code: "receipt-persist-failed" };
        };
        // 中间收据失败也会使执行结果不确定，终态必须保存同一个降级结果。
        if (receiptFailed) downgrade();
        let persisted = true;
        try { receipts.writeTerminal(policy, outcome); } catch { persisted = false; }
        if (!persisted) {
          // 没有终态收据就不能报告确定结果：降级为 unknown，并继续持有许可。
          downgrade();
        }
        if (receiptFailed) persisted = false;
        const releasable = persisted && (["verified", "verified-by-recovery"].includes(outcome.cleanup));
        if (releasable) permit.release();
        resolve({ outcome, output, receiptPersisted: persisted, permitReleased: releasable });
      };
      const fail = (code: string): void => { evidence.hostFailure ??= code; finish(); };
      const requestStop = (reason: StopReason): void => {
        if (stopRequested || finished) return;
        stopRequested = true;
        evidence.stopReason = reason satisfies OutcomeStopReason;
        try { channel?.send(encodeHostFrame({ v: COMMAND_SANDBOX_PROTOCOL_VERSION, type: "stop", executionId: policy.executionId, reason })); } catch { fail("helper-write-failed"); return; }
        graceTimer = setTimeout(() => fail("stop-timeout"), graceMs);
      };
      const onAbort = (): void => requestStop("cancelled");

      const append = (stream: "stdout" | "stderr", data: Buffer): void => {
        const room = maxOutput - outputBytes[stream];
        if (room <= 0) { if (data.length > 0) { output.truncated = true; streamCapped[stream] = true; } return; }
        const kept = data.length <= room ? data : data.subarray(0, room);
        outputParts[stream].push(kept);
        outputBytes[stream] += kept.length;
        if (kept.length < data.length) { output.truncated = true; streamCapped[stream] = true; }
      };

      const handle = (frame: HelperFrame): void => {
        if (frame.executionId !== policy.executionId) throw new ProtocolError("execution-id-mismatch", "帧的 executionId 与本次执行不符");
        switch (frame.type) {
          case "started":
            if (evidence.started) throw new ProtocolError("frame-out-of-order", "重复的 started 帧");
            evidence.started = true;
            startedIdentity = frame.identity;
            evidence.denialCoverage = frame.denialCoverage as DenialCoverage;
            try { receipts.writeStarted(policy, { identity: frame.identity, denialCoverage: frame.denialCoverage }); }
            catch { receiptFailed = true; requestStop("cancelled"); }
            return;
          case "output":
            if (!evidence.started || evidence.exit) throw new ProtocolError("frame-out-of-order", "output 帧出现在 started 之前或 exit 之后");
            if (frame.seq !== nextSeq) throw new ProtocolError("output-sequence-invalid", "output 序号不连续");
            nextSeq += 1;
            append(frame.stream, frame.data);
            return;
          case "output-truncated":
            if (!evidence.started || evidence.exit) throw new ProtocolError("frame-out-of-order", "output-truncated 帧出现在 started 之前或 exit 之后");
            if (nativeTruncated.has(frame.stream)) throw new ProtocolError("frame-out-of-order", "同一输出流重复的 output-truncated 帧");
            nativeTruncated.add(frame.stream);
            streamCapped[frame.stream] = true;
            output.truncated = true;
            return;
          case "denial":
            evidence.denialCategory = frame.category as DenialCategory;
            return;
          case "exit":
            if (!evidence.started || evidence.exit) throw new ProtocolError("frame-out-of-order", "exit 帧缺少 started 或重复");
            evidence.exit = { code: frame.code, signal: frame.signal };
            return;
          case "cleanup":
            if (!evidence.exit) throw new ProtocolError("frame-out-of-order", "cleanup 帧出现在 exit 之前");
            evidence.cleanupVerified = frame.verified;
            finish();
            return;
          case "error":
            evidence.helperError = { code: frame.code, phase: frame.phase, launched: frame.launched };
            finish();
            return;
        }
      };

      try { channel = this.options.spawnHelper({ executionId: policy.executionId }); }
      catch { evidence.helperError = { code: "backend-unavailable", phase: "launch", launched: false }; finish(); return; }
      channel.onData((chunk) => {
        if (finished || helperClosed || awaitingClose) return;
        try { for (const frame of decoder.push(chunk)) { if (finished) break; handle(frame); } }
        catch (error) { fail(error instanceof ProtocolError ? error.code : "helper-protocol-error"); }
      });
      channel.onClose(() => {
        if (finished || recoveryAttempted) return;
        helperClosed = true;
        evidence.hostFailure ??= decoder.hasPartialFrame ? "helper-eof-partial-frame" : "helper-eof";
        clearTimeout(timer); clearTimeout(graceTimer);
        input.signal?.removeEventListener("abort", onAbort);
        if (!startedIdentity || evidence.cleanupVerified === true || !this.options.recoverScratch) { finish(); return; }
        recoveryAttempted = true;
        const recoveryFrame = { v: COMMAND_SANDBOX_PROTOCOL_VERSION, type: "run" as const, executionId: policy.executionId, policy, interpreter: policy.interpreter, argv, recoverIdentities: [startedIdentity] };
        let recoveryTimer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => { recoveryTimer = setTimeout(() => reject(new Error("recovery-timeout")), this.options.recoveryTimeoutMs ?? 10_000); });
        let recovery: Promise<void>;
        try { recovery = this.options.recoverScratch(recoveryFrame); } catch { recovery = Promise.reject(new Error("recovery-failed")); }
        void Promise.race([recovery, timeout]).then(() => { recovered = true; }, () => { /* uncertain cleanup retains the permit */ }).finally(() => { clearTimeout(recoveryTimer); finish(); });
      });
      try {
        const failure = input.signal?.aborted ? "cancelled-before-launch" : input.recheckBeforeLaunch?.();
        if (failure || input.signal?.aborted) { evidence.cleanupVerified = true; fail(failure ?? "cancelled-before-launch"); return; }
      } catch { evidence.cleanupVerified = true; fail("launch-recheck-failed"); return; }
      input.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        channel.send(encodeHostFrame({
          v: COMMAND_SANDBOX_PROTOCOL_VERSION, type: "run", executionId: policy.executionId, policy,
          interpreter: policy.interpreter, argv,
        }));
        evidence.requestSent = true;
      } catch { evidence.requestSent = true; fail("helper-write-failed"); return; }
      timer = setTimeout(() => requestStop("timeout"), input.timeoutMs);
    });
  }
}
