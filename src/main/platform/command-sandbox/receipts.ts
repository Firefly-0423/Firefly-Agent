// 命令沙箱的持久收据：每次执行一个文件，原子写入，带完整性校验。
// 收据只用于核对和恢复：缺失、损坏、伪造、过期或不匹配的收据一律视为“结果未知”，
// 重启恢复只读取收据，永远不会重新执行命令。设计见 docs/design/command-sandbox.md。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { COMMAND_SANDBOX_PROTOCOL_VERSION, type CommandOutcome, type DenialCoverage, type OutcomeCleanup, type OutcomeEffect, type OutcomeKind, type OutcomeStopReason, type ProcessIdentity } from "./protocol";
import { COMMAND_SANDBOX_POLICY_VERSION, type CommandSandboxPolicy } from "./policy";

export const COMMAND_SANDBOX_RECEIPT_VERSION = 1;
const EXECUTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ReceiptPhase = "intent" | "started" | "terminal";
const PHASE_ORDER: Record<ReceiptPhase, number> = { intent: 0, started: 1, terminal: 2 };

export interface TerminalRecord {
  outcome: OutcomeKind;
  effect: OutcomeEffect;
  stopReason: OutcomeStopReason;
  exitCode: number | null;
  cleanup: OutcomeCleanup;
  denialCoverage: DenialCoverage;
  denialObserved: boolean;
  code?: string;
}

export interface ReceiptBody {
  receiptVersion: number;
  protocolVersion: number;
  policyVersion: number;
  policyDigest: string;
  executionId: string;
  phase: ReceiptPhase;
  /** 启动意图在放行任何用户代码之前落盘，所以任何收据都意味着“可能已尝试启动”。 */
  launchAttempted: true;
  started?: { identity: ProcessIdentity; denialCoverage: DenialCoverage };
  terminal?: TerminalRecord;
}
export interface Receipt extends ReceiptBody { mac: string }

export type ReceiptRejection = "corrupt" | "forged" | "stale" | "mismatch";
export type ReceiptReadResult =
  | { state: "missing" }
  | { state: "invalid"; reason: ReceiptRejection }
  | { state: "valid"; receipt: Receipt };

export type RecoveryRecord =
  | { executionId: string; outcome: "recorded"; terminal: TerminalRecord; replay: false }
  | { executionId: string; outcome: "unknown"; reason: ReceiptRejection | "no-terminal-record"; replay: false };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 策略摘要：把执行与它的策略绑定，收据里的摘要不符即视为不匹配。 */
export function policyDigest(policy: CommandSandboxPolicy): string {
  return createHash("sha256").update(canonical(policy)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

function shapeValid(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const phase = value.phase;
  if (phase !== "intent" && phase !== "started" && phase !== "terminal") return false;
  if (typeof value.executionId !== "string" || !EXECUTION_ID.test(value.executionId)) return false;
  for (const field of ["receiptVersion", "protocolVersion", "policyVersion"]) if (!Number.isInteger(value[field])) return false;
  if (typeof value.policyDigest !== "string" || typeof value.mac !== "string" || value.launchAttempted !== true) return false;
  if (phase === "started" || (phase === "terminal" && value.started !== undefined)) {
    const started = value.started;
    if (!isRecord(started) || !isRecord(started.identity) || !Number.isInteger(started.identity.pid) || typeof started.identity.startTime !== "string") return false;
  }
  if (phase === "terminal" && !isRecord(value.terminal)) return false;
  return true;
}

export class ReceiptStore {
  /**
   * @param directory 宿主独占的收据目录，必须位于所有授权根目录之外。
   * @param key 宿主持有的完整性密钥；工作负载读不到它，因此无法伪造收据。
   */
  constructor(private readonly directory: string, private readonly key: Buffer) {
    if (key.length < 16) throw new Error("RECEIPT_KEY_TOO_SHORT");
  }

  private fileFor(executionId: string): string {
    if (!EXECUTION_ID.test(executionId)) throw new Error("RECEIPT_EXECUTION_ID_INVALID");
    return path.join(this.directory, `${executionId}.json`);
  }
  private mac(body: ReceiptBody): string { return createHmac("sha256", this.key).update(canonical(body)).digest("hex"); }
  private store(executionId: string): AtomicJsonStore<Receipt> { return new AtomicJsonStore<Receipt>(this.fileFor(executionId), shapeValid); }

  read(executionId: string): ReceiptReadResult {
    const file = this.fileFor(executionId);
    let bytes: string;
    try { bytes = fs.readFileSync(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
      return { state: "invalid", reason: "corrupt" };
    }
    let parsed: unknown;
    try { parsed = JSON.parse(bytes); } catch { return { state: "invalid", reason: "corrupt" }; }
    if (!shapeValid(parsed)) return { state: "invalid", reason: "corrupt" };
    const receipt = parsed as Receipt;
    const { mac, ...body } = receipt;
    const expected = Buffer.from(this.mac(body as ReceiptBody), "hex");
    const actual = Buffer.from(mac, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { state: "invalid", reason: "forged" };
    if (receipt.executionId !== executionId) return { state: "invalid", reason: "mismatch" };
    if (receipt.receiptVersion !== COMMAND_SANDBOX_RECEIPT_VERSION || receipt.protocolVersion !== COMMAND_SANDBOX_PROTOCOL_VERSION || receipt.policyVersion !== COMMAND_SANDBOX_POLICY_VERSION) {
      return { state: "invalid", reason: "stale" };
    }
    return { state: "valid", receipt };
  }

  private write(body: ReceiptBody): void {
    this.store(body.executionId).write({ ...body, mac: this.mac(body) });
  }

  /** 放行任何用户代码之前调用。已存在任何收据（含损坏的）都会拒绝，这是重放防护的一部分。 */
  writeIntent(policy: CommandSandboxPolicy): void {
    if (this.read(policy.executionId).state !== "missing") throw new Error("RECEIPT_ALREADY_EXISTS");
    this.write({
      receiptVersion: COMMAND_SANDBOX_RECEIPT_VERSION, protocolVersion: COMMAND_SANDBOX_PROTOCOL_VERSION,
      policyVersion: policy.version, policyDigest: policyDigest(policy), executionId: policy.executionId,
      phase: "intent", launchAttempted: true,
    });
  }

  private advance(executionId: string, phase: ReceiptPhase, policyDigestValue: string, patch: Partial<ReceiptBody>): void {
    const current = this.read(executionId);
    if (current.state !== "valid") throw new Error("RECEIPT_PREVIOUS_INVALID");
    const { mac: _mac, ...body } = current.receipt;
    if (body.policyDigest !== policyDigestValue) throw new Error("RECEIPT_POLICY_MISMATCH");
    if (PHASE_ORDER[phase] <= PHASE_ORDER[body.phase]) throw new Error("RECEIPT_PHASE_REGRESSION");
    this.write({ ...body, ...patch, phase });
  }

  writeStarted(policy: CommandSandboxPolicy, started: { identity: ProcessIdentity; denialCoverage: DenialCoverage }): void {
    this.advance(policy.executionId, "started", policyDigest(policy), { started });
  }

  writeTerminal(policy: CommandSandboxPolicy, outcome: CommandOutcome): void {
    const terminal: TerminalRecord = {
      outcome: outcome.kind, effect: outcome.effect, stopReason: outcome.stopReason, exitCode: outcome.exitCode,
      cleanup: outcome.cleanup, denialCoverage: outcome.denialCoverage, denialObserved: outcome.kind === "policy-denial" || outcome.denialCategory !== undefined,
      ...(outcome.code ? { code: outcome.code } : {}),
    };
    // 启动前就失败的执行没有 started 记录，终态收据照常写入。
    this.advance(policy.executionId, "terminal", policyDigest(policy), { terminal });
  }

  /**
   * 重启恢复：只读取收据并报告，从不执行命令。没有可信终态记录的执行一律是 unknown。
   * 非收据文件（临时文件、备份）被忽略。
   */
  recover(): RecoveryRecord[] {
    let names: string[];
    try { names = fs.readdirSync(this.directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: RecoveryRecord[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json") && EXECUTION_ID.test(entry.slice(0, -5))).sort()) {
      const executionId = name.slice(0, -5);
      const result = this.read(executionId);
      if (result.state === "missing") continue;
      if (result.state === "invalid") { records.push({ executionId, outcome: "unknown", reason: result.reason, replay: false }); continue; }
      const terminal = result.receipt.terminal;
      records.push(result.receipt.phase === "terminal" && terminal
        ? { executionId, outcome: "recorded", terminal, replay: false }
        : { executionId, outcome: "unknown", reason: "no-terminal-record", replay: false });
    }
    return records;
  }
}
