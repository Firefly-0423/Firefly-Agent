import { describe, expect, it } from "vitest";
import {
  deriveCommandSandboxPolicy, evaluateSandboxHost, interpreterLaneFor,
  type CommandSandboxRequest, type SandboxHostFacts, type SandboxInterpreterKind,
} from "./policy";

const host: SandboxHostFacts = {
  platform: "win32", arch: "x64", windowsBuild: 26100, systemRoot: "C:\\Windows", programFiles: "C:\\Program Files",
};
const base: CommandSandboxRequest = {
  profile: { kind: "level", level: "per-action" },
  host,
  workspaceRoot: "D:\\Work\\Project",
  executionId: "exec-1",
  runtimeReadOnlyPaths: [],
  interpreter: { kind: "cmd", executable: "C:\\Windows\\System32\\cmd.exe" },
  protectedPaths: { dataDir: "C:\\Users\\u\\AppData\\Roaming\\Firefly-1.2.0", installDir: "C:\\Users\\u\\AppData\\Local\\Programs\\Firefly", helperPaths: ["C:\\Users\\u\\AppData\\Local\\Firefly\\helper"] },
};
const request = (patch: Partial<CommandSandboxRequest>): CommandSandboxRequest => ({ ...base, ...patch });
const refusal = (code: string) => expect.objectContaining({ ok: false, code });

describe("strict policy derivation for permitted profiles", () => {
  it.each([
    {
      name: "per-action gives the workspace read-write plus scratch, offline, no fallback",
      patch: {},
      expected: {
        profile: "per-action", workspace: { root: "D:\\Work\\Project", access: "read-write" },
        readWritePaths: ["D:\\Work\\Project", "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
      },
    },
    {
      name: "read-only keeps the workspace read-only and writes only to scratch",
      patch: { profile: { kind: "level", level: "read-only" } as const },
      expected: {
        profile: "read-only", workspace: { root: "D:\\Work\\Project", access: "read-only" },
        readWritePaths: ["D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
      },
    },
    {
      name: "unattended workspace tier is read-write and offline",
      patch: { profile: { kind: "unattended-workspace" } as const, workspaceIdentity: { deviceId: "0".repeat(32), fileId: "1".repeat(32) } },
      expected: {
        profile: "unattended-workspace", workspace: { root: "D:\\Work\\Project", access: "read-write", identity: { deviceId: "0".repeat(32), fileId: "1".repeat(32) } },
        readWritePaths: ["D:\\Work\\Project", "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
      },
    },
  ])("$name", ({ patch, expected }) => {
    expect(deriveCommandSandboxPolicy(request(patch))).toEqual({
      ok: true,
      policy: {
        version: 2, lane: "strict", fallback: "never", executionId: "exec-1",
        cwd: "D:\\Work\\Project", scratchDir: "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1",
        readOnlyPaths: [], network: { mode: "deny-all" },
        interpreter: { kind: "cmd", executable: "C:\\Windows\\System32\\cmd.exe" },
        ...expected,
      },
    });
  });

  it("canonicalizes slashes, case and trailing separators, and defaults cwd to the root", () => {
    const decision = deriveCommandSandboxPolicy(request({ workspaceRoot: "D:/Work/Project/", cwd: "d:\\work\\project\\src\\" }));
    expect(decision).toMatchObject({ ok: true, policy: { workspace: { root: "D:\\Work\\Project" }, cwd: "D:\\work\\project\\src" } });
  });

  it("sorts runtime read-only paths, drops nested duplicates and keeps official PowerShell 7 runnable", () => {
    const decision = deriveCommandSandboxPolicy(request({
      interpreter: { kind: "powershell7", executable: "c:\\program files\\powershell\\7\\pwsh.exe" },
      runtimeReadOnlyPaths: ["C:\\Program Files\\PowerShell\\7\\Modules", "C:\\Program Files\\PowerShell\\7", "C:\\Tools", "c:\\tools"],
    }));
    expect(decision).toMatchObject({ ok: true, policy: { readOnlyPaths: ["C:\\Program Files\\PowerShell\\7", "C:\\Tools"] } });
  });

  it.each([
    ["cmd", "C:\\Windows\\System32\\cmd.exe"],
    ["powershell5", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
    ["powershell7", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"],
  ] as const)("accepts %s at its official location", (kind, executable) => {
    expect(deriveCommandSandboxPolicy(request({ interpreter: { kind, executable } }))).toMatchObject({ ok: true, policy: { interpreter: { kind, executable } } });
  });

  it("returns a frozen path list so later steps cannot widen a derived policy in place", () => {
    const decision = deriveCommandSandboxPolicy(request({}));
    if (!decision.ok) throw new Error("expected a policy");
    expect(Object.isFrozen(decision.policy.readWritePaths)).toBe(true);
    expect(Object.isFrozen(decision.policy.readOnlyPaths)).toBe(true);
  });
});

describe("refusals never produce a policy", () => {
  it.each([
    { name: "full access is the direct lane", patch: { profile: { kind: "level", level: "full" } as const }, code: "full-access-is-direct" },
    { name: "an unrecognized level", patch: { profile: { kind: "level", level: "root" } as never }, code: "unknown-profile" },
    { name: "an unrecognized profile kind", patch: { profile: { kind: "other" } as never }, code: "unknown-profile" },
    { name: "a domain request", patch: { requestedDomains: ["example.com"] }, code: "domain-access-unavailable" },
    { name: "an execution id with a path separator", patch: { executionId: "..\\evil" }, code: "invalid-execution-id" },
    { name: "an empty execution id", patch: { executionId: "" }, code: "invalid-execution-id" },
  ])("$name -> $code", ({ patch, code }) => {
    expect(deriveCommandSandboxPolicy(request(patch))).toEqual({ ok: false, code, detail: expect.any(String) });
  });

  it.each(["NUL", "con", "COM1", "Lpt9", "aux", "prn"])("execution id %s is a Windows reserved device name -> invalid-execution-id", (executionId) => {
    expect(deriveCommandSandboxPolicy(request({ executionId }))).toEqual({ ok: false, code: "invalid-execution-id", detail: expect.any(String) });
  });

  it("a normal execution id still derives the unchanged scratch directory", () => {
    expect(deriveCommandSandboxPolicy(request({ executionId: "exec-01" }))).toMatchObject({
      ok: true, policy: { scratchDir: "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-01" },
    });
  });

  it("an empty domain list is the same as no request: still offline", () => {
    expect(deriveCommandSandboxPolicy(request({ requestedDomains: [] }))).toMatchObject({ ok: true, policy: { network: { mode: "deny-all" } } });
  });
});

describe("host platform matrix", () => {
  it.each([
    { name: "Windows 11 x64 build 22000", host: { ...host, windowsBuild: 22000 }, code: null },
    { name: "Windows 11 x64 build 26100", host, code: null },
    { name: "Windows 10 build 21999", host: { ...host, windowsBuild: 21999 }, code: "host-windows-version-unsupported" },
    { name: "Windows without a build number", host: { ...host, windowsBuild: undefined }, code: "host-windows-version-unsupported" },
    { name: "Windows ARM64", host: { ...host, arch: "arm64" }, code: "host-architecture-unsupported" },
    { name: "macOS", host: { ...host, platform: "darwin", arch: "arm64" }, code: "host-platform-unsupported" },
    { name: "Linux x64", host: { ...host, platform: "linux" }, code: "host-platform-unsupported" },
    { name: "an unknown platform", host: { ...host, platform: "freebsd" }, code: "host-platform-unsupported" },
  ])("$name -> $code", ({ host: facts, code }) => {
    const refused = evaluateSandboxHost(facts);
    if (code === null) expect(refused).toBeNull(); else expect(refused).toEqual({ ok: false, code, detail: expect.any(String) });
    expect(deriveCommandSandboxPolicy(request({ host: facts })).ok).toBe(code === null);
  });
});

describe("interpreter matrix", () => {
  it.each([
    ["cmd", "restricted"], ["powershell7", "restricted"], ["powershell5", "restricted"],
    ["powershell7-store", "full-access-only"], ["git-bash", "full-access-only"], ["other", "unsupported"],
  ] as const)("%s is %s", (kind: SandboxInterpreterKind, lane) => {
    expect(interpreterLaneFor(kind)).toBe(lane);
  });

  it.each([
    { name: "Store PowerShell", interpreter: { kind: "powershell7-store", executable: "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.5.0.0_x64__8wekyb3d8bbwe\\pwsh.exe" } as const, code: "interpreter-full-access-only" },
    { name: "Git Bash", interpreter: { kind: "git-bash", executable: "C:\\Program Files\\Git\\bin\\bash.exe" } as const, code: "interpreter-full-access-only" },
    { name: "an unlisted shell", interpreter: { kind: "other", executable: "C:\\Tools\\zsh.exe" } as const, code: "interpreter-unsupported" },
    { name: "a WindowsApps alias claiming to be PowerShell 7", interpreter: { kind: "powershell7", executable: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" } as const, code: "interpreter-not-official-install" },
    { name: "a cmd.exe copied outside System32", interpreter: { kind: "cmd", executable: "D:\\Work\\Project\\cmd.exe" } as const, code: "interpreter-not-official-install" },
    { name: "a relative interpreter path", interpreter: { kind: "cmd", executable: "cmd.exe" } as const, code: "invalid-path" },
  ])("$name -> $code", ({ interpreter, code }) => {
    expect(deriveCommandSandboxPolicy(request({ interpreter }))).toEqual({ ok: false, code, detail: expect.any(String) });
  });
});

describe("workspace, cwd and protected path overlap", () => {
  it.each([
    { name: "a relative workspace root", patch: { workspaceRoot: "Project" }, code: "invalid-path" },
    { name: "a UNC workspace root", patch: { workspaceRoot: "\\\\server\\share\\Project" }, code: "invalid-path" },
    { name: "a device-namespace workspace root", patch: { workspaceRoot: "\\\\?\\D:\\Work\\Project" }, code: "invalid-path" },
    { name: "a workspace root with a parent segment", patch: { workspaceRoot: "D:\\Work\\..\\Other" }, code: "invalid-path" },
    { name: "a workspace root with an alternate data stream", patch: { workspaceRoot: "D:\\Work\\Project:stream" }, code: "invalid-path" },
    { name: "a workspace root with an 8.3 short name", patch: { workspaceRoot: "D:\\PROGRA~1\\Project" }, code: "invalid-path" },
    { name: "a workspace root with a reserved device name", patch: { workspaceRoot: "D:\\Work\\NUL" }, code: "invalid-path" },
    { name: "a workspace root ending with a dot", patch: { workspaceRoot: "D:\\Work\\Project." }, code: "invalid-path" },
    { name: "a whole drive as the workspace", patch: { workspaceRoot: "D:\\" }, code: "workspace-too-broad" },
    { name: "cwd outside the workspace", patch: { cwd: "D:\\Work\\Other" }, code: "cwd-outside-workspace" },
    { name: "cwd on a sibling sharing the name prefix", patch: { cwd: "D:\\Work\\Project-evil" }, code: "cwd-outside-workspace" },
    { name: "cwd climbing out through a parent segment", patch: { cwd: "D:\\Work\\Project\\..\\Other" }, code: "invalid-path" },
  ])("$name -> $code", ({ patch, code }) => {
    expect(deriveCommandSandboxPolicy(request(patch))).toEqual({ ok: false, code, detail: expect.any(String) });
  });

  it.each([
    { name: "the workspace is the Firefly data directory", workspaceRoot: "C:\\Users\\u\\AppData\\Roaming\\Firefly-1.2.0" },
    { name: "the workspace is inside the data directory", workspaceRoot: "c:\\users\\u\\appdata\\roaming\\firefly-1.2.0\\workspaces\\a" },
    { name: "the workspace contains the data directory", workspaceRoot: "C:\\Users\\u" },
    { name: "the workspace is inside the install directory", workspaceRoot: "C:\\Users\\u\\AppData\\Local\\Programs\\Firefly\\resources" },
    { name: "the workspace contains a helper path", workspaceRoot: "C:\\Users\\u\\AppData\\Local\\Firefly" },
  ])("$name -> workspace-overlaps-protected-path", ({ workspaceRoot }) => {
    expect(deriveCommandSandboxPolicy(request({ workspaceRoot }))).toEqual({ ok: false, code: "workspace-overlaps-protected-path", detail: expect.any(String) });
  });

  it("a sibling that only shares a name prefix with a protected path is allowed", () => {
    expect(deriveCommandSandboxPolicy(request({ workspaceRoot: "C:\\Users\\u\\AppData\\Roaming\\Firefly-1.2.0-notes" })).ok).toBe(true);
  });

  it.each([
    { name: "a read-only path equal to the workspace", paths: ["D:\\Work\\Project"], code: "runtime-path-overlaps-workspace" },
    { name: "a read-only path inside the workspace", paths: ["D:\\Work\\Project\\vendor"], code: "runtime-path-overlaps-workspace" },
    { name: "a read-only path containing the workspace", paths: ["D:\\Work"], code: "runtime-path-overlaps-workspace" },
    { name: "a read-only path equal to the data directory", paths: ["C:\\Users\\u\\AppData\\Roaming\\Firefly-1.2.0"], code: "runtime-path-overlaps-protected-path" },
    { name: "a read-only path containing the install directory", paths: ["C:\\Users\\u\\AppData\\Local\\Programs"], code: "runtime-path-overlaps-protected-path" },
    { name: "a read-only path inside a helper path", paths: ["C:\\Users\\u\\AppData\\Local\\Firefly\\helper\\bin"], code: "runtime-path-overlaps-protected-path" },
    { name: "a relative read-only path", paths: ["tools"], code: "invalid-path" },
  ])("$name -> $code", ({ paths, code }) => {
    expect(deriveCommandSandboxPolicy(request({ runtimeReadOnlyPaths: paths }))).toEqual({ ok: false, code, detail: expect.any(String) });
  });

  it("a malformed protected path refuses instead of being skipped", () => {
    expect(deriveCommandSandboxPolicy(request({ protectedPaths: { ...base.protectedPaths, helperPaths: ["helper"] } })))
      .toEqual({ ok: false, code: "invalid-path", detail: expect.any(String) });
  });
});

describe("permission level mapping is total and never widens", () => {
  it.each(["read-only", "per-action"] as const)("%s refuses nothing on a qualified host and stays offline", (level) => {
    const decision = deriveCommandSandboxPolicy(request({ profile: { kind: "level", level } }));
    expect(decision).toMatchObject({ ok: true, policy: { network: { mode: "deny-all" }, fallback: "never", lane: "strict" } });
  });

  it("every refusal is a typed object with no policy attached", () => {
    const decision = deriveCommandSandboxPolicy(request({ profile: { kind: "level", level: "full" } }));
    expect(decision).toEqual(refusal("full-access-is-direct"));
    expect("policy" in decision).toBe(false);
  });
});
