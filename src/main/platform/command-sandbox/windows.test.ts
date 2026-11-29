import { describe, expect, it } from "vitest";
import { deriveCommandSandboxPolicy, type CommandSandboxPolicy, type SandboxHostFacts } from "./policy";
import { buildInterpreterArgv, evaluateMxcProbe, POWERSHELL_UTF8_PREAMBLE, mapPolicyToMxcFilesystem, selectRestrictedInterpreter, type MxcProbeReport } from "./windows";

const host: SandboxHostFacts = { platform: "win32", arch: "x64", windowsBuild: 26100, systemRoot: "C:\\Windows", programFiles: "C:\\Program Files" };
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const CMD = "C:\\Windows\\System32\\cmd.exe";
const PS5 = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const goodProbe = (): MxcProbeReport => ({
  ok: true, mxcVersion: "1.0.0",
  probe: { tier: "base-container", needsDaclAugmentation: false, warnings: [], probes: { baseContainerApiPresent: true } },
});
const withProbe = (patch: Record<string, unknown>): MxcProbeReport => {
  const report = goodProbe();
  return { ...report, probe: { ...(report.probe as Record<string, unknown>), ...patch } };
};

describe("native capability evaluation", () => {
  it("accepts only native base-container without DACL augmentation, errors or warnings", () => {
    expect(evaluateMxcProbe(goodProbe())).toEqual({ ok: true, mxcVersion: "1.0.0" });
  });

  it.each([
    { name: "probe process failure", report: { ok: false, error: "boom" } as MxcProbeReport, code: "backend-probe-failed" },
    { name: "native probe error", report: withProbe({ error: "no container api" }), code: "backend-probe-failed" },
    { name: "appcontainer-dacl tier", report: withProbe({ tier: "appcontainer-dacl" }), code: "backend-tier-unsupported" },
    { name: "appcontainer-bfs tier", report: withProbe({ tier: "appcontainer-bfs" }), code: "backend-tier-unsupported" },
    { name: "DACL augmentation needed", report: withProbe({ needsDaclAugmentation: true }), code: "backend-dacl-augmentation-required" },
    { name: "BaseContainer API absent", report: withProbe({ probes: { baseContainerApiPresent: false } }), code: "backend-base-container-missing" },
    { name: "any backend warning", report: withProbe({ warnings: ["degraded"] }), code: "backend-probe-warnings" },
    { name: "missing tier", report: withProbe({ tier: undefined }), code: "backend-probe-malformed" },
    { name: "warnings of the wrong type", report: withProbe({ warnings: "none" }), code: "backend-probe-malformed" },
    { name: "no version", report: { ok: true, probe: (goodProbe().probe) } as MxcProbeReport, code: "backend-probe-malformed" },
    { name: "non-object probe", report: { ok: true, mxcVersion: "1.0.0", probe: "x" } as MxcProbeReport, code: "backend-probe-malformed" },
  ])("refuses $name with $code", ({ report, code }) => {
    expect(evaluateMxcProbe(report)).toEqual(expect.objectContaining({ ok: false, code }));
  });
});

describe("interpreter selection", () => {
  const present = (...files: string[]) => (file: string) => files.includes(file);
  const pick = (choice: Parameters<typeof selectRestrictedInterpreter>[0]["choice"], files: string[]) =>
    selectRestrictedInterpreter({ host, choice, exists: present(...files) });

  it.each([
    { name: "official PowerShell 7 wins", files: [PWSH, CMD, PS5], kind: "powershell7", readOnly: ["C:\\Program Files\\PowerShell\\7"] },
    { name: "CMD when PowerShell 7 is absent", files: [CMD, PS5], kind: "cmd", readOnly: [] },
    { name: "PowerShell 5.1 only when nothing else exists", files: [PS5], kind: "powershell5", readOnly: [] },
  ])("auto: $name", ({ files, kind, readOnly }) => {
    const selection = pick("auto", files);
    expect(selection).toEqual({ ok: true, interpreter: expect.objectContaining({ kind, runtimeReadOnlyPaths: readOnly }) });
  });

  it("auto with no interpreter refuses instead of guessing", () => {
    expect(pick("auto", [])).toEqual(expect.objectContaining({ ok: false, code: "interpreter-unavailable" }));
  });

  it("an explicit kind that is missing is refused rather than replaced by another interpreter", () => {
    expect(pick("powershell7", [CMD, PS5])).toEqual(expect.objectContaining({ ok: false, code: "interpreter-unavailable" }));
  });

  it.each([
    { name: "Store PowerShell kind", choice: "powershell7-store" as const, code: "interpreter-full-access-only" },
    { name: "Git Bash kind", choice: "git-bash" as const, code: "interpreter-full-access-only" },
    { name: "unknown kind", choice: "other" as const, code: "interpreter-unsupported" },
    { name: "WindowsApps alias path", choice: { executable: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" }, code: "interpreter-full-access-only" },
    { name: "Program Files WindowsApps path", choice: { executable: "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.5_x64__8wekyb3d8bbwe\\pwsh.exe" }, code: "interpreter-full-access-only" },
    { name: "Git Bash path", choice: { executable: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" }, code: "interpreter-full-access-only" },
    { name: "copied pwsh outside the official location", choice: { executable: "D:\\tools\\pwsh.exe" }, code: "interpreter-not-official-install" },
    { name: "unrelated executable", choice: { executable: "C:\\Windows\\System32\\notepad.exe" }, code: "interpreter-unsupported" },
  ])("$name is refused with $code", ({ choice, code }) => {
    expect(pick(choice, [PWSH, CMD, PS5])).toEqual(expect.objectContaining({ ok: false, code }));
  });

  it("an official path given with different case selects the official interpreter", () => {
    expect(pick({ executable: "c:\\program files\\powershell\\7\\PWSH.EXE" }, [PWSH])).toEqual({ ok: true, interpreter: expect.objectContaining({ kind: "powershell7", executable: PWSH }) });
  });
});

describe("interpreter arguments", () => {
  it("CMD gets /d /s /c with the raw command and PowerShell gets no profile and no prompts", () => {
    expect(buildInterpreterArgv("cmd", "echo hi")).toEqual({ ok: true, argv: ["/d", "/s", "/c", "echo hi"] });
    expect(buildInterpreterArgv("powershell7", "Get-Date")).toEqual({ ok: true, argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${POWERSHELL_UTF8_PREAMBLE}Get-Date`] });
    expect(buildInterpreterArgv("powershell5", "Get-Date")).toEqual({ ok: true, argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${POWERSHELL_UTF8_PREAMBLE}Get-Date`] });
  });

  it.each([
    { name: "empty command", kind: "cmd" as const, command: "  " },
    { name: "NUL in command", kind: "powershell7" as const, command: "a\0b" },
    { name: "multi-line CMD command (cmd /c would run only the first line)", kind: "cmd" as const, command: "echo a\r\necho b" },
  ])("refuses $name", ({ kind, command }) => {
    expect(buildInterpreterArgv(kind, command)).toEqual(expect.objectContaining({ ok: false, code: "command-invalid" }));
  });

  it("allows multi-line PowerShell scripts", () => {
    expect(buildInterpreterArgv("powershell7", "a\nb")).toEqual({ ok: true, argv: expect.arrayContaining([`${POWERSHELL_UTF8_PREAMBLE}a\nb`]) });
  });

  it("PowerShell switches the console output encoding to UTF-8 before the user command; CMD is left untouched", () => {
    // The container has no console, so the output code page would fall back to 437 and Chinese text would become "??".
    expect(POWERSHELL_UTF8_PREAMBLE).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    const result = buildInterpreterArgv("powershell5", "Write-Output x");
    expect(result).toEqual({ ok: true, argv: expect.any(Array) });
    expect(result.ok && result.argv.at(-1)).toBe(`${POWERSHELL_UTF8_PREAMBLE}Write-Output x`);
    expect(buildInterpreterArgv("cmd", "echo x")).toEqual({ ok: true, argv: ["/d", "/s", "/c", "echo x"] });
  });
});

describe("policy to MXC path mapping", () => {
  const derive = (level: "read-only" | "per-action", runtime: string[] = []): CommandSandboxPolicy => {
    const decision = deriveCommandSandboxPolicy({
      profile: { kind: "level", level }, host, workspaceRoot: "D:\\Work\\Project", executionId: "exec-1", runtimeReadOnlyPaths: runtime,
      interpreter: { kind: "powershell7", executable: PWSH },
      protectedPaths: { dataDir: "C:\\Data", installDir: "C:\\Install", helperPaths: ["C:\\Helper"] },
    });
    if (!decision.ok) throw new Error(decision.code);
    return decision.policy;
  };

  it("read-write: the workspace and scratch are writable and appear nowhere in the read-only list", () => {
    expect(mapPolicyToMxcFilesystem(derive("per-action", ["C:\\Program Files\\PowerShell\\7"]))).toEqual({
      readonlyPaths: ["C:\\Program Files\\PowerShell\\7"],
      readwritePaths: ["D:\\Work\\Project", "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
    });
  });

  it("read-only: the workspace root becomes a read-only grant and only scratch is writable", () => {
    expect(mapPolicyToMxcFilesystem(derive("read-only", ["C:\\Program Files\\PowerShell\\7"]))).toEqual({
      readonlyPaths: ["C:\\Program Files\\PowerShell\\7", "D:\\Work\\Project"],
      readwritePaths: ["D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
    });
  });

  it("drops a read-only entry that is also granted writable, whatever its case or trailing slash", () => {
    const policy = { ...derive("per-action"), readOnlyPaths: ["d:\\work\\project\\", "C:\\Runtime"] } as CommandSandboxPolicy;
    expect(mapPolicyToMxcFilesystem(policy).readonlyPaths).toEqual(["C:\\Runtime"]);
  });
});
