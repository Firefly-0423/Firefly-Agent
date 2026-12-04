// 命令沙箱的严格策略：由一次运行的资源请求推导每次执行的不可变策略。
// 纯函数，没有 I/O，不读环境、不碰文件系统。路径一律按 Windows 语义（path.win32）处理，
// 因此在任何宿主上都得到同样的结果。设计见 docs/design/command-sandbox.md。
import { win32 } from "path";
import type { AgentFileAccessLevel } from "../permission/permission-policy";

export const COMMAND_SANDBOX_POLICY_VERSION = 2;

export interface SandboxRootIdentity { readonly deviceId: string; readonly fileId: string }
export function validRootIdentity(value: unknown): value is SandboxRootIdentity {
  if (typeof value !== "object" || value === null) return false;
  const id = value as SandboxRootIdentity;
  return typeof id.deviceId === "string" && /^[0-9a-f]{32}$/.test(id.deviceId)
    && typeof id.fileId === "string" && /^[0-9a-f]{32}$/.test(id.fileId);
}

/** 受限通道可能遇到的解释器类别。 */
export type SandboxInterpreterKind =
  | "cmd" | "powershell7" | "powershell5" | "powershell7-store" | "git-bash" | "other";

export type SandboxInterpreterLane = "restricted" | "full-access-only" | "unsupported";

/** 策略来源：沿用现有权限档位，或无人值守工作区档（运行本地策略，不是新的全局档位）。 */
export type SandboxProfile =
  | { kind: "level"; level: AgentFileAccessLevel }
  | { kind: "unattended-workspace" };

export interface SandboxHostFacts {
  platform: string;
  arch: string;
  /** Windows 构建号；Windows 11 从 22000 起。非 Windows 宿主可省略。 */
  windowsBuild?: number;
  /** 例如 C:\Windows。 */
  systemRoot: string;
  /** 例如 C:\Program Files。 */
  programFiles: string;
}

export interface SandboxProtectedPaths {
  /** Firefly 用户数据目录。 */
  dataDir: string;
  /** Firefly 安装目录。 */
  installDir: string;
  /** 辅助进程、收据等受信任文件所在目录。 */
  helperPaths: readonly string[];
}

export interface SandboxInterpreterRequest {
  kind: SandboxInterpreterKind;
  /** 已解析的绝对路径。 */
  executable: string;
}

export interface CommandSandboxRequest {
  profile: SandboxProfile;
  host: SandboxHostFacts;
  /** 主进程持有的、已规范化的可信工作区根目录。 */
  workspaceRoot: string;
  workspaceIdentity?: SandboxRootIdentity;
  /** 命令工作目录；省略时取工作区根目录。 */
  cwd?: string;
  /** 本次执行的标识，用作临时目录名，只能含字母、数字、下划线和短横线。 */
  executionId: string;
  /** 运行时依赖的只读目录（官方 PowerShell 7 的安装目录等），由调用方显式给出。 */
  runtimeReadOnlyPaths: readonly string[];
  interpreter: SandboxInterpreterRequest;
  protectedPaths: SandboxProtectedPaths;
  /** 请求的联网域名。第一版不支持，非空即拒绝。 */
  requestedDomains?: readonly string[];
}

export type CommandSandboxRefusalCode =
  | "workspace-identity-required"
  | "full-access-is-direct"
  | "unknown-profile"
  | "host-platform-unsupported"
  | "host-architecture-unsupported"
  | "host-windows-version-unsupported"
  | "interpreter-full-access-only"
  | "interpreter-unsupported"
  | "interpreter-not-official-install"
  | "invalid-path"
  | "invalid-execution-id"
  | "workspace-too-broad"
  | "workspace-overlaps-protected-path"
  | "cwd-outside-workspace"
  | "runtime-path-overlaps-workspace"
  | "runtime-path-overlaps-protected-path"
  | "domain-access-unavailable";

export interface CommandSandboxRefusal {
  ok: false;
  code: CommandSandboxRefusalCode;
  detail: string;
}

export interface CommandSandboxPolicy {
  readonly version: typeof COMMAND_SANDBOX_POLICY_VERSION;
  readonly lane: "strict";
  /** 选择严格通道后永不回退到直接执行。 */
  readonly fallback: "never";
  readonly profile: "read-only" | "per-action" | "unattended-workspace";
  readonly executionId: string;
  readonly workspace: { readonly root: string; readonly access: "read-only" | "read-write"; readonly identity?: SandboxRootIdentity };
  readonly cwd: string;
  /** 每次执行独立的临时目录，位于工作区内。 */
  readonly scratchDir: string;
  readonly readOnlyPaths: readonly string[];
  readonly readWritePaths: readonly string[];
  readonly network: { readonly mode: "deny-all" };
  readonly interpreter: { readonly kind: SandboxInterpreterKind; readonly executable: string };
}

export type CommandSandboxDecision = { ok: true; policy: CommandSandboxPolicy } | CommandSandboxRefusal;

export const SANDBOX_SCRATCH_PARENT = ".firefly-sandbox-tmp";
const MIN_WINDOWS_11_BUILD = 22000;
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const EXECUTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function refuse(code: CommandSandboxRefusalCode, detail: string): CommandSandboxRefusal {
  return { ok: false, code, detail };
}

interface Canonical { path: string; key: string }

/**
 * 只接受盘符绝对路径的规范写法。UNC、设备路径、相对路径、`..` 段、备用数据流、
 * 保留设备名、尾部点或空格、8.3 短名一律视为不可信别名并拒绝。
 */
function canonicalize(raw: unknown): Canonical | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) return null;
  if (!/^[A-Za-z]:[\\/]/.test(raw)) return null;
  if (raw.split(/[\\/]/).includes("..")) return null;
  const normalized = win32.normalize(raw);
  const root = win32.parse(normalized).root;
  const segments = normalized.slice(root.length).split("\\").filter(Boolean);
  for (const segment of segments) {
    if (/[<>:"|?*]/.test(segment) || /[. ]$/.test(segment) || /~\d/.test(segment) || RESERVED_DEVICE_NAME.test(segment)) return null;
  }
  const drive = root.slice(0, 2).toUpperCase();
  const path = segments.length === 0 ? `${drive}\\` : `${drive}\\${segments.join("\\")}`;
  return { path, key: path.toLowerCase() };
}

const isDriveRoot = (value: Canonical): boolean => value.key.length === 3;
function contains(parent: Canonical, child: Canonical): boolean {
  if (parent.key === child.key) return true;
  const prefix = parent.key.endsWith("\\") ? parent.key : `${parent.key}\\`;
  return child.key.startsWith(prefix);
}
const overlaps = (a: Canonical, b: Canonical): boolean => contains(a, b) || contains(b, a);

/** 宿主矩阵：第一版只有 Windows 11 x64 提供严格通道。 */
export function evaluateSandboxHost(host: SandboxHostFacts): CommandSandboxRefusal | null {
  if (host.platform === "darwin") return refuse("host-platform-unsupported", "macOS 暂无严格命令沙箱");
  if (host.platform === "linux") return refuse("host-platform-unsupported", "Linux 严格命令沙箱尚未提供");
  if (host.platform !== "win32") return refuse("host-platform-unsupported", `不支持的平台：${host.platform}`);
  if (host.arch !== "x64") return refuse("host-architecture-unsupported", `Windows 严格命令沙箱仅支持 x64，当前为 ${host.arch}`);
  if (typeof host.windowsBuild !== "number" || !Number.isFinite(host.windowsBuild) || host.windowsBuild < MIN_WINDOWS_11_BUILD) {
    return refuse("host-windows-version-unsupported", "Windows 严格命令沙箱需要 Windows 11");
  }
  return null;
}

/** 解释器矩阵：哪些解释器可以进入受限通道。 */
export function interpreterLaneFor(kind: SandboxInterpreterKind): SandboxInterpreterLane {
  switch (kind) {
    case "cmd":
    case "powershell7":
    case "powershell5":
      return "restricted";
    case "powershell7-store":
    case "git-bash":
      return "full-access-only";
    default:
      return "unsupported";
  }
}

function expectedInterpreterPath(kind: SandboxInterpreterKind, host: SandboxHostFacts): string | null {
  const system = canonicalize(host.systemRoot);
  const programs = canonicalize(host.programFiles);
  if (!system || !programs) return null;
  switch (kind) {
    case "cmd": return `${system.path}\\System32\\cmd.exe`;
    case "powershell5": return `${system.path}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    case "powershell7": return `${programs.path}\\PowerShell\\7\\pwsh.exe`;
    default: return null;
  }
}

type ResolvedProfile = { name: CommandSandboxPolicy["profile"]; access: "read-only" | "read-write" };

function resolveProfile(profile: SandboxProfile): ResolvedProfile | CommandSandboxRefusal {
  if (profile.kind === "unattended-workspace") return { name: "unattended-workspace", access: "read-write" };
  if (profile.kind === "level") {
    switch (profile.level) {
      case "read-only": return { name: "read-only", access: "read-only" };
      case "per-action": return { name: "per-action", access: "read-write" };
      case "full": return refuse("full-access-is-direct", "完全访问档位使用直接执行通道，不进入严格沙箱");
    }
  }
  return refuse("unknown-profile", "无法识别的沙箱档位");
}

/** 推导一次执行的严格策略。任何一项不满足都返回带稳定代码的拒绝，绝不降级。 */
export function deriveCommandSandboxPolicy(request: CommandSandboxRequest): CommandSandboxDecision {
  const profile = resolveProfile(request.profile);
  if ("code" in profile) return profile;
  const hostRefusal = evaluateSandboxHost(request.host);
  if (hostRefusal) return hostRefusal;
  if (request.requestedDomains && request.requestedDomains.length > 0) {
    return refuse("domain-access-unavailable", "第一版沙箱命令完全离线，不支持域名白名单");
  }
  if (!EXECUTION_ID.test(request.executionId)) return refuse("invalid-execution-id", "executionId 只能含字母、数字、下划线和短横线");
  if (RESERVED_DEVICE_NAME.test(request.executionId)) return refuse("invalid-execution-id", "executionId 不能是 Windows 保留设备名");

  const lane = interpreterLaneFor(request.interpreter.kind);
  if (lane === "full-access-only") return refuse("interpreter-full-access-only", `${request.interpreter.kind} 只能在完全访问档位使用`);
  if (lane === "unsupported") return refuse("interpreter-unsupported", "该解释器不在受限通道支持范围内");
  const executable = canonicalize(request.interpreter.executable);
  const expected = expectedInterpreterPath(request.interpreter.kind, request.host);
  if (!executable || !expected) return refuse("invalid-path", "解释器路径或系统目录不是规范的绝对路径");
  if (executable.key !== expected.toLowerCase()) {
    return refuse("interpreter-not-official-install", `解释器必须位于官方安装位置：${expected}`);
  }

  const root = canonicalize(request.workspaceRoot);
  if (!root) return refuse("invalid-path", "工作区根目录不是规范的绝对路径");
  if (isDriveRoot(root)) return refuse("workspace-too-broad", "不能把整个磁盘根目录作为工作区");
  if (profile.name === "unattended-workspace" && !validRootIdentity(request.workspaceIdentity)) return refuse("workspace-identity-required", "Native grant root identity required");
  const cwd = canonicalize(request.cwd ?? request.workspaceRoot);
  if (!cwd) return refuse("invalid-path", "cwd 不是规范的绝对路径");
  if (!contains(root, cwd)) return refuse("cwd-outside-workspace", "cwd 必须位于工作区内");

  const protectedInputs = [request.protectedPaths.dataDir, request.protectedPaths.installDir, ...request.protectedPaths.helperPaths];
  const protectedPaths: Canonical[] = [];
  for (const raw of protectedInputs) {
    const value = canonicalize(raw);
    if (!value) return refuse("invalid-path", "受保护路径不是规范的绝对路径");
    protectedPaths.push(value);
  }
  if (protectedPaths.some((guarded) => overlaps(root, guarded))) {
    return refuse("workspace-overlaps-protected-path", "工作区不能包含或位于 Firefly 数据目录、安装目录或辅助程序路径内");
  }

  const readOnly = new Map<string, Canonical>();
  for (const raw of request.runtimeReadOnlyPaths) {
    const value = canonicalize(raw);
    if (!value) return refuse("invalid-path", "运行时只读路径不是规范的绝对路径");
    if (overlaps(root, value)) return refuse("runtime-path-overlaps-workspace", "运行时只读路径不能与工作区重叠");
    if (protectedPaths.some((guarded) => overlaps(value, guarded))) {
      return refuse("runtime-path-overlaps-protected-path", "运行时只读路径不能包含或位于受保护路径内");
    }
    if (!readOnly.has(value.key)) readOnly.set(value.key, value);
  }
  // 被其他条目完全覆盖的只读路径是冗余的，去掉后输出顺序固定。
  const kept = [...readOnly.values()]
    .filter((value) => ![...readOnly.values()].some((other) => other.key !== value.key && contains(other, value)))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((value) => value.path);

  const scratch = canonicalize(`${root.path}\\${SANDBOX_SCRATCH_PARENT}\\${request.executionId}`);
  if (!scratch) return refuse("invalid-path", "临时目录路径不是规范的绝对路径");
  const scratchDir = scratch.path;
  // 只读档位下工作区只读，仅临时目录可写。
  const readWritePaths = profile.access === "read-write" ? [root.path, scratchDir] : [scratchDir];
  const policy: CommandSandboxPolicy = {
    version: COMMAND_SANDBOX_POLICY_VERSION,
    lane: "strict",
    fallback: "never",
    profile: profile.name,
    executionId: request.executionId,
    workspace: { root: root.path, access: profile.access, ...(profile.name === "unattended-workspace" && request.workspaceIdentity ? { identity: Object.freeze({ ...request.workspaceIdentity }) } : {}) },
    cwd: cwd.path,
    scratchDir,
    readOnlyPaths: Object.freeze(kept),
    readWritePaths: Object.freeze(readWritePaths),
    network: { mode: "deny-all" },
    interpreter: { kind: request.interpreter.kind, executable: executable.path },
  };
  return { ok: true, policy };
}
