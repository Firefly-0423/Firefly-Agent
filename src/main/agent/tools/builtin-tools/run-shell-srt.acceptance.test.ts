import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSandbox } from "../../sandbox/sandbox-exec";
import { waitForShellJob, disposeAllShellJobs } from "./shell-job-manager";
import { runShellTool } from "./run-shell-tool";

// Opt in only on an already provisioned Windows host. Real SRT, policy, Job
// Object, execution and cancellation; only the profile roots are synthetic.
const host = vi.hoisted(() => ({ home: "", data: "", level: "per-action" }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => host.home }));
vi.mock("../../../base/storage/storage-context", () => ({
  getStorageContext: () => ({ dataRoot: host.data, configRoot: host.data, sessionRoot: host.data }),
}));
vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => host.data } }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => host.level }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, LogTag: { Runtime: "runtime", BuiltinTools: "tools" } }));

describe.runIf(process.platform === "win32" && process.env.FIREFLY_SRT_STEP1_ACCEPTANCE === "1")("real srt-win through run_shell", () => {
  let dir: string, project: string, control: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "firefly-srt-acceptance-"));
    control = mkdtempSync(join(tmpdir(), "firefly-srt-control-"));
    project = join(dir, "project"); host.home = join(dir, "home"); host.data = join(dir, "private-test");
    for (const folder of [project, host.home, host.data]) mkdirSync(folder);
    writeFileSync(join(project, "hello.txt"), "SRT-WORKSPACE-OK");
    writeFileSync(join(host.data, "marker.txt"), "SYNTHETIC-OUTSIDE");
    await initSandbox();
  });
  afterAll(() => {
    disposeAllShellJobs();
    if (control?.startsWith(join(tmpdir(), "firefly-srt-control-"))) rmdirSync(control);
    if (dir?.startsWith(join(tmpdir(), "firefly-srt-acceptance-"))) rmSync(dir, { recursive: true, force: true });
  });

  async function run(command: string, background = false, signal?: AbortSignal, timeout = 15000) {
    const args = { command, shell: "cmd", run_in_background: background, timeout_ms: timeout };
    return JSON.parse(await runShellTool.execute(args, {
      userQuery: "unattended SRT verification", resolvedWorkspaceRoot: project, signal,
      fileAccessLevel: host.level as "per-action" | "read-only",
      authorizedToolCall: { toolId: "run_shell", approvalRequired: true, args },
    }));
  }
  it.each([false, true])("refuses strict workspace shell before any launch: background=%s", async background => {
    const marker = join(project, "strict-denied.txt");
    const args = { command: "echo NOT-ALLOWED> strict-denied.txt", run_in_background: background };
    await expect(runShellTool.execute(args, {
      userQuery: "synthetic", resolvedWorkspaceRoot: project, permissionMode: "allow_all",
      strictWorkspacePolicy: { taskId: "t", runId: "r", grantId: "g", grantGeneration: 1, rootPath: project,
        rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) }, policyVersion: "v1", allowReplay: false,
        isGrantActive: () => true, allowedToolIds: new Set(["read_file", "write_file", "apply_patch"]) },
    })).rejects.toMatchObject({ code: "E_WORKSPACE_TOOL_NOT_ALLOWED", effectState: "not_applied", retryable: false });
    expect(existsSync(marker)).toBe(false);
  });

  function aclSnapshot(control: string): string {
    const paths = [dir, project, host.data, join(host.data, "marker.txt"), control];
    return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        paths.map(p => "[IO." + (p.endsWith("marker.txt") ? "File" : "Directory") +
          "]::GetAccessControl('" + p.replaceAll("'", "''") + "').GetSecurityDescriptorSddlForm('Access')").join("; ")],
      { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
  }

  // This fixture only accepts simple allow ACEs. Windows may recompute inherited
  // duplicates and merge redundant grants on SetSecurityInfo. Compare both the
  // explicit and total rights per trustee/scope, and report exact DACL drift too.
  function grants(sddl: string, explicitOnly: boolean): string {
    if (!/^D:(?:AI)?(?:\(A;[A-Z]*;[^;()]+;;;[^;()]+\))+$/.test(sddl)) throw Error("Unsupported synthetic DACL");
    const entries = new Map<string, number>();
    for (const match of sddl.matchAll(/\(A;([A-Z]*);([^;()]+);;;([^;()]+)\)/g)) {
      const [, flags, mask, trustee] = match;
      if (explicitOnly && flags.includes("ID")) continue;
      const hex = /^0x[\da-f]+$/i.test(mask);
      const key = [trustee, flags.replace("ID", ""), hex ? "mask" : mask].join("|");
      entries.set(key, (entries.get(key) ?? 0) | (hex ? Number(mask) : 1));
    }
    return JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)));
  }

  async function verifyAcl(before: string, after: string) {
    const sdk = await import("@anthropic-ai/sandbox-runtime");
    const status = await sdk.checkWindowsSandboxStatusAsync({ srtWin: sdk.resolveSrtWin({ path: sdk.VENDORED_SRT_WIN_EXE }) });
    const sb = status.user.sid;
    if (!sb) throw Error("Missing sandbox identity");
    const rows = after.split(/\r?\n/);
    expect(rows).toHaveLength(5);
    before.split(/\r?\n/).forEach((old, i) => {
      const current = rows[i];
      if (i === 4) expect(current === old, "untouched sibling control").toBe(true);
      expect(current.includes(";" + sb + ")"), "sandbox account ACE left behind").toBe(false);
      expect(grants(old, true) === grants(current, true), "explicit grant set changed").toBe(true);
      expect(grants(old, false) === grants(current, false), "total grant set changed").toBe(true);
      const count = (s: string) => (s.match(/\(/g) ?? []).length;
      console.info("Synthetic DACL " + JSON.stringify({ row: i, rawEqual: old === current, before: count(old),
        after: count(current), autoInherited: current.startsWith("D:AI"), grantsEqual: true, sandboxAce: false }));
    });
  }

  it.each(["read-only", "per-action"])("%s reads the project and refuses a real read and write to a synthetic protected sibling", async level => {
    host.level = level;
    const before = aclSnapshot(control);
    expect(before.split(/\r?\n/)).toHaveLength(5);
    const local = await run("type hello.txt");
    expect(local).toMatchObject({ success: true, sandboxed: true, exitCode: 0, stdout: "SRT-WORKSPACE-OK" });
    const write = await run("echo OK> in-project.txt");
    expect(write).toMatchObject({ success: level === "per-action", sandboxed: true });
    expect(existsSync(join(project, "in-project.txt"))).toBe(level === "per-action");
    const denied = await run("type ..\\private-test\\marker.txt");
    expect(denied).toMatchObject({ success: false, sandboxed: true, errorCode: "E_SHELL_EXIT" });
    expect(denied.stdout).not.toContain("SYNTHETIC-OUTSIDE");
    expect(denied.stderr).toMatch(/denied|拒绝/i);
    const outside = await run("echo SHOULD-NOT-APPEAR> ..\\private-test\\new.txt");
    expect(outside).toMatchObject({ success: false, sandboxed: true, errorCode: "E_SHELL_EXIT" });
    expect(outside.stderr).toMatch(/denied|拒绝/i);
    expect(existsSync(join(host.data, "new.txt"))).toBe(false);
    expect(readFileSync(join(host.data, "marker.txt"), "utf8")).toBe("SYNTHETIC-OUTSIDE");
    await verifyAcl(before, aclSnapshot(control));
  }, 60000);

  // Only query the live numeric pid emitted by this test and its parents,
  // never command lines. Follow both srt-win hops up to our Job supervisor.
  function ancestry(pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("missing pid");
    const script = [
      "$id=" + pid,
      "for($i=0;$i -lt 8 -and $id -gt 0 -and $id -ne " + process.pid + ";$i++){",
      '$p=Get-CimInstance Win32_Process -Filter ("ProcessId="+$id) -Property Name,ProcessId,ParentProcessId -ErrorAction Stop',
      "if(!$p){throw 'child already exited'}",
      'Write-Output ($p.Name+":"+$p.ProcessId)',
      "$id=$p.ParentProcessId",
      "}",
      "if($id -ne " + process.pid + "){throw 'unconfirmed ancestry'}",
    ].join("\n");
    return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 6000 })
      .trim().split(/\r?\n/).map(value => ({ name: value.split(":")[0].toLowerCase(), pid: Number(value.split(":")[1]) }));
  }

  it.each([
    { background: false, stop: "timeout" }, { background: false, stop: "cancel" },
    { background: true, stop: "timeout" }, { background: true, stop: "cancel" },
  ])("reaps live SRT process tree: background=$background $stop", async ({ background, stop }) => {
    host.level = "per-action";
    const marker = "pid-" + background + "-" + stop + ".txt";
    const command = "powershell.exe -NoProfile -NonInteractive -Command \"[IO.File]::WriteAllText('" + marker + "',[string]$PID); Start-Sleep -Seconds 25\"";
    const ctrl = new AbortController();
    const pending = run(command, background, ctrl.signal, stop === "timeout" ? 7500 : 16000);
    const job = background ? await pending : undefined;
    if (background) expect(job).toMatchObject({ ranInBackground: true, sandboxed: true, success: true });
    let chain: ReturnType<typeof ancestry>;
    try {
      await vi.waitFor(() => expect(readFileSync(join(project, marker), "utf8")).toMatch(/^\d+$/), { timeout: 5500 });
      chain = ancestry(Number(readFileSync(join(project, marker), "utf8")));
      expect(chain[0].name).toBe("powershell.exe");
      expect(chain.some(p => p.name === "cmd.exe")).toBe(true);
      expect(chain.filter(p => p.name === "srt-win.exe")).toHaveLength(2);
      expect(chain.at(-1)?.name).toBe("powershell.exe");
      console.info("Observed own chain: " + chain.map(p => p.name).join(" <- "));
    } catch (err) {
      ctrl.abort();
      await pending;
      throw err;
    }
    if (stop === "cancel") ctrl.abort();
    if (background) {
      await vi.waitFor(async () => expect(await waitForShellJob(job.jobId, 0)).toMatchObject({
        status: stop === "cancel" ? "stopped" : "timed_out", processSettled: true,
      }), { timeout: 10000, interval: 100 });
    } else {
      expect(await pending).toMatchObject({ success: false, errorCode: stop === "cancel" ? "E_ABORTED" : "E_TOOL_TIMEOUT", sandboxed: true });
    }
    for (const node of chain) {
      expect(() => process.kill(node.pid, 0), node.name).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }
  }, 22000);
});
