// Windows 后端的纯逻辑：原生能力判定、解释器选择、策略到 MXC 路径的精确映射、解释器参数。
// 没有 I/O（文件是否存在由调用方注入），所以在任何宿主上都可测试。启动辅助进程见 mxc-host.ts。
// 设计见 docs/design/command-sandbox.md。
import { win32 } from "path";
import { insertPowershellPreamble } from "./powershell-preamble";
import {
  interpreterLaneFor,
  type CommandSandboxPolicy, type CommandSandboxRefusalCode, type SandboxHostFacts, type SandboxInterpreterKind,
} from "./policy";

/** 辅助进程 `--probe` 返回的原生探测结果（MXC 请求探测的 JSON，只取本模块关心的字段）。 */
export interface MxcProbeReport {
  windowsBuild?: unknown; v?: unknown; policyVersion?: unknown; rootBindingVersion?: unknown; rootBindingMxcCompatible?: unknown;
  ok: boolean;
  mxcVersion?: string;
  error?: string;
  probe?: unknown;
}

export type WindowsBackendRefusalCode =
  | "backend-probe-failed"
  | "backend-probe-malformed"
  | "backend-tier-unsupported"
  | "backend-dacl-augmentation-required"
  | "backend-base-container-missing"
  | "backend-probe-warnings";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 能力判定：必须是原生 base-container、没有 DACL 增强、没有探测错误、没有警告。
 * 任何含糊（缺字段、类型不对、有警告）都拒绝，绝不降级。
 */
export function evaluateMxcProbe(report: MxcProbeReport): { ok: true; mxcVersion: string } | { ok: false; code: WindowsBackendRefusalCode; detail: string } {
  const fail = (code: WindowsBackendRefusalCode, detail: string) => ({ ok: false as const, code, detail });
  if (!report.ok) return fail("backend-probe-failed", report.error ?? "探测失败");
  const probe = report.probe;
  if (!isRecord(probe) || typeof report.mxcVersion !== "string") return fail("backend-probe-malformed", "探测结果缺少必要字段");
  if (probe.error !== undefined) return fail("backend-probe-failed", String(probe.error));
  if (typeof probe.tier !== "string" || typeof probe.needsDaclAugmentation !== "boolean" || !Array.isArray(probe.warnings) || !isRecord(probe.probes)) {
    return fail("backend-probe-malformed", "探测结果字段类型不符");
  }
  if (probe.tier !== "base-container") return fail("backend-tier-unsupported", `隔离层级是 ${probe.tier}，需要 base-container`);
  if (probe.needsDaclAugmentation) return fail("backend-dacl-augmentation-required", "后端需要修改 DACL，严格通道不接受");
  if (probe.probes.baseContainerApiPresent !== true) return fail("backend-base-container-missing", "原生 BaseContainer 接口不存在");
  if (probe.warnings.length > 0) return fail("backend-probe-warnings", "后端报告了警告，无法证明策略被有效执行");
  return { ok: true, mxcVersion: report.mxcVersion };
}

export type InterpreterChoice = "auto" | SandboxInterpreterKind | { executable: string };
export type InterpreterRefusalCode = Extract<CommandSandboxRefusalCode, "interpreter-full-access-only" | "interpreter-unsupported" | "interpreter-not-official-install"> | "interpreter-unavailable";

export interface SelectedInterpreter {
  kind: "cmd" | "powershell7" | "powershell5";
  executable: string;
  /** 解释器自身运行所需的只读目录（官方 PowerShell 7 的安装目录）。 */
  runtimeReadOnlyPaths: readonly string[];
}

export type InterpreterSelection = { ok: true; interpreter: SelectedInterpreter } | { ok: false; code: InterpreterRefusalCode; detail: string };

const RESTRICTED: readonly SelectedInterpreter["kind"][] = ["powershell7", "cmd", "powershell5"];

function officialPath(kind: SelectedInterpreter["kind"], host: SandboxHostFacts): string {
  switch (kind) {
    case "cmd": return win32.join(host.systemRoot, "System32", "cmd.exe");
    case "powershell5": return win32.join(host.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    case "powershell7": return win32.join(host.programFiles, "PowerShell", "7", "pwsh.exe");
  }
}

function build(kind: SelectedInterpreter["kind"], host: SandboxHostFacts): SelectedInterpreter {
  return {
    kind,
    executable: officialPath(kind, host),
    runtimeReadOnlyPaths: kind === "powershell7" ? [win32.join(host.programFiles, "PowerShell", "7")] : [],
  };
}

/** 把一个具体的可执行文件路径归类；WindowsApps 别名和复制到别处的文件不在受限通道内。 */
function classifyExecutable(executable: string, host: SandboxHostFacts): InterpreterSelection {
  const normalized = win32.normalize(executable).toLowerCase();
  for (const kind of RESTRICTED) {
    if (normalized === officialPath(kind, host).toLowerCase()) return { ok: true, interpreter: build(kind, host) };
  }
  const name = win32.basename(normalized);
  if (/[\\/]windowsapps[\\/]/.test(normalized) && (name === "pwsh.exe" || name === "powershell.exe")) {
    return { ok: false, code: "interpreter-full-access-only", detail: "Microsoft Store / WindowsApps 版 PowerShell 只能在完全访问档位使用" };
  }
  if (name === "bash.exe" || name === "sh.exe") return { ok: false, code: "interpreter-full-access-only", detail: "Git Bash 只能在完全访问档位使用" };
  if (name === "cmd.exe" || name === "pwsh.exe" || name === "powershell.exe") {
    return { ok: false, code: "interpreter-not-official-install", detail: "解释器必须位于官方安装位置" };
  }
  return { ok: false, code: "interpreter-unsupported", detail: "该解释器不在受限通道支持范围内" };
}

/**
 * 解释器选择。自动：官方 PowerShell 7 → CMD → PowerShell 5.1，取第一个存在的官方安装；
 * 显式种类或路径：按矩阵判定，不存在则拒绝而不是换一个。`exists` 由调用方注入。
 */
export function selectRestrictedInterpreter(options: { host: SandboxHostFacts; choice: InterpreterChoice; exists: (path: string) => boolean }): InterpreterSelection {
  const { host, choice, exists } = options;
  const available = (kind: SelectedInterpreter["kind"]): InterpreterSelection => {
    const candidate = build(kind, host);
    return exists(candidate.executable)
      ? { ok: true, interpreter: candidate }
      : { ok: false, code: "interpreter-unavailable", detail: `未找到官方安装的 ${kind}` };
  };
  if (choice === "auto") {
    for (const kind of RESTRICTED) {
      const found = available(kind);
      if (found.ok) return found;
    }
    return { ok: false, code: "interpreter-unavailable", detail: "没有可用的受限解释器" };
  }
  if (typeof choice === "object") {
    const classified = classifyExecutable(choice.executable, host);
    return classified.ok ? available(classified.interpreter.kind) : classified;
  }
  const lane = interpreterLaneFor(choice);
  if (lane === "full-access-only") return { ok: false, code: "interpreter-full-access-only", detail: `${choice} 只能在完全访问档位使用` };
  if (lane === "unsupported") return { ok: false, code: "interpreter-unsupported", detail: "该解释器不在受限通道支持范围内" };
  return available(choice as SelectedInterpreter["kind"]);
}

export type ArgvResult = { ok: true; argv: readonly string[] } | { ok: false; code: "command-invalid"; detail: string };

export const POWERSHELL_UTF8_PREAMBLE = "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ";

/** 解释器参数：CMD 用 /d（不跑 AutoRun）/s /c；PowerShell 不加载配置文件、不交互。 */
export function buildInterpreterArgv(kind: SelectedInterpreter["kind"], command: string): ArgvResult {
  if (typeof command !== "string" || command.trim() === "" || command.includes("\0")) {
    return { ok: false, code: "command-invalid", detail: "命令为空或含 NUL" };
  }
  if (kind === "cmd") {
    // cmd /c 只执行第一行，多行命令会被静默截断，含糊就拒绝。
    if (/[\r\n]/.test(command)) return { ok: false, code: "command-invalid", detail: "CMD 命令不能包含换行" };
    return { ok: true, argv: ["/d", "/s", "/c", command] };
  }
  // 无控制台时输出代码页回落到 437；在 using/param 后或最早执行的命名块内切到 UTF-8。
  // 保持顶层 -Command，避免脚本块包装改变最后一条失败语句的退出码；不确定的头部沿用位置 0。
  return { ok: true, argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", insertPowershellPreamble(command, POWERSHELL_UTF8_PREAMBLE)] };
}

export interface MxcFilesystemMapping { readonlyPaths: readonly string[]; readwritePaths: readonly string[] }

/**
 * 策略到 MXC 路径的精确映射：只读目录加上（只读档位下的）工作区根，可写目录原样；
 * 同一路径授予读写后不再出现在只读列表。辅助进程按同一规则自行推导并校验。
 */
export function mapPolicyToMxcFilesystem(policy: CommandSandboxPolicy): MxcFilesystemMapping {
  const key = (value: string): string => value.replace(/\\+$/, "").toLowerCase();
  const readwritePaths = [...policy.readWritePaths];
  const written = new Set(readwritePaths.map(key));
  const readonly = new Map<string, string>();
  const candidates = policy.workspace.access === "read-only" ? [...policy.readOnlyPaths, policy.workspace.root] : [...policy.readOnlyPaths];
  for (const path of candidates) if (!written.has(key(path)) && !readonly.has(key(path))) readonly.set(key(path), path);
  return { readonlyPaths: [...readonly.values()], readwritePaths };
}
