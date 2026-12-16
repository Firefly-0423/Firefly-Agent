import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSandbox, normalizeWinGrantPath } from "../../sandbox/sandbox-exec";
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
  let dir: string, project: string, control: string, siblingDir: string;
  let extDriveDir: string | undefined, extProject: string | undefined, extSibling: string | undefined, extData: string | undefined;
  let extDriveLabel = "E:\\";
  let controlGrantRoot: string;
  let initialAcl: string;
  let srtVersion = "0.0.71";
  const markerText = "SYNTHETIC-OUTSIDE";

  async function querySrtStatus() {
    const sdk = await import("@anthropic-ai/sandbox-runtime");
    const helper = sdk.resolveSrtWin({ path: sdk.VENDORED_SRT_WIN_EXE });
    const result = spawnSync(helper.exe, [...helper.prependArgs, "user", "status"],
      { windowsHide: true, encoding: "utf8", timeout: 10000 });
    if (result.status !== 0) throw Error("SRT user status unavailable");
    return { helper, status: JSON.parse(result.stdout) };
  }

  function sddlOf(targetPath: string): string {
    return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        "[IO." + (targetPath.endsWith(".txt") ? "File" : "Directory") +
        "]::GetAccessControl('" + targetPath.replaceAll("'", "''") + "').GetSecurityDescriptorSddlForm('Access')"],
      { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
  }

  function assertNoSrtOrCapabilityAce(targetPath: string, sid: string, group: string) {
    const sddl = sddlOf(targetPath);
    expect(sddl.includes(";" + sid + ")"), `SRT user ACE remained on ${targetPath}`).toBe(false);
    expect(sddl.includes(";" + group + ")"), `SRT group ACE remained on ${targetPath}`).toBe(false);
    expect(/S-1-0-1936880739-/i.test(sddl), `Capability SID ACE remained on ${targetPath}`).toBe(false);
  }

  async function assertRootAutoRevoked(targetRoot: string) {
    if (srtVersion === "0.0.71") return;
    const { status } = await querySrtStatus();
    const { sid, group_sid: group } = status.user ?? {};
    const targetNorm = normalizeWinGrantPath(targetRoot);
    const roots = (status.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
    const pending = (status.persistent_grants?.pending ?? []).map((r: string) => normalizeWinGrantPath(r));
    expect(roots.includes(targetNorm), "New root still in persistent_grants.roots").toBe(false);
    expect(pending.includes(targetNorm), "New root still in persistent_grants.pending").toBe(false);
    expect(roots.includes(normalizeWinGrantPath(controlGrantRoot)), "Pre-existing control root was wrongly revoked").toBe(true);
    assertNoSrtOrCapabilityAce(targetRoot, sid, group);
  }

  beforeAll(async () => {
    srtVersion = JSON.parse(readFileSync(join(process.cwd(), "node_modules/@anthropic-ai/sandbox-runtime/package.json"), "utf8")).version;
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "firefly-srt-acceptance-")));
    control = realpathSync.native(mkdtempSync(join(tmpdir(), "firefly-srt-control-")));
    project = join(dir, "project"); siblingDir = join(dir, "sibling");
    host.home = join(dir, "home"); host.data = join(dir, "private-test");
    controlGrantRoot = join(dir, "preexisting-control-grant");
    for (const folder of [project, siblingDir, host.home, host.data, controlGrantRoot]) mkdirSync(folder);
    writeFileSync(join(project, "hello.txt"), "SRT-WORKSPACE-OK");
    writeFileSync(join(host.data, "marker.txt"), markerText);

    const hasEDrive = existsSync("E:\\");
    const targetExtRoot = hasEDrive ? "E:\\" : existsSync("D:\\") ? "D:\\" : undefined;
    extDriveLabel = hasEDrive ? "E:\\" : "D:\\";
    if (targetExtRoot) {
      try {
        extDriveDir = mkdtempSync(join(targetExtRoot, "firefly-srt-ext-"));
        if (!hasEDrive) {
          // Only simulate E-drive ACL on D:\ fallback when no real E:\ exists.
          spawnSync("icacls", [extDriveDir, "/grant", "Authenticated Users:(OI)(CI)(M)", "BUILTIN\\Users:(OI)(CI)(RX)"], { windowsHide: true });
        }
        extProject = join(extDriveDir, "project");
        extSibling = join(extDriveDir, "sibling");
        extData = join(extDriveDir, "private-test");
        mkdirSync(extProject);
        mkdirSync(extSibling);
        mkdirSync(extData);
        writeFileSync(join(extProject, "hello.txt"), "SRT-EXT-DRIVE-OK");
        writeFileSync(join(extData, "marker.txt"), markerText);
      } catch {
        extDriveDir = undefined;
      }
    }

    const identityProbe = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"],
      { windowsHide: true, encoding: "utf8", timeout: 6000 });
    const isAdmin = (identityProbe.stdout ?? "").trim().toLowerCase() === "true";
    const mainDriveLabel = dir.slice(0, 3).toUpperCase();

    if (srtVersion !== "0.0.71") {
      const sdk = await import("@anthropic-ai/sandbox-runtime");
      const helper = sdk.resolveSrtWin({ path: sdk.VENDORED_SRT_WIN_EXE });
      const preWfp = await sdk.checkWindowsSandboxStatusAsync({ srtWin: helper });
      console.info("SRT_IDENTITY " + JSON.stringify({ isAdmin, wfpState: preWfp.wfp.state, mainDriveLabel, hasEDrive, extDriveLabel }));
      if (process.env.FIREFLY_SRT_REQUIRE_STANDARD_USER === "1") {
        expect(isAdmin, "Standard user acceptance must not run elevated").toBe(false);
        expect(preWfp.wfp.state, "Non-admin must see cannot-read for WFP").toBe("cannot-read");
        expect(mainDriveLabel, "Main fixture must be on C:\\").toBe("C:\\");
        expect(hasEDrive && !!extDriveDir, "Real E:\\ NTFS volume must exist and be writable").toBe(true);
      }
      await sdk.SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { allowRead: [], allowWrite: [controlGrantRoot], denyRead: [], denyWrite: [] },
        windows: { srtWin: { path: helper.exe } },
      });
      await sdk.SandboxManager.reset();
      const { status } = await querySrtStatus();
      const roots = (status.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
      const matched = roots.includes(normalizeWinGrantPath(controlGrantRoot));
      if (!matched) {
        console.error("CONTROL_GRANT_DEBUG " + JSON.stringify({ state: status.persistent_grants?.state, rootsCount: roots.length }));
      }
      expect(matched, "controlGrantRoot must be persisted before tests").toBe(true);
    }

    initialAcl = aclSnapshot(control);
    await initSandbox();
  });

  afterAll(async () => {
    try {
      disposeAllShellJobs();
      if (srtVersion !== "0.0.71") {
        const { helper, status } = await querySrtStatus();
        const roots = (status.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
        expect(roots.includes(normalizeWinGrantPath(controlGrantRoot))).toBe(true);
        spawnSync(helper.exe, [...helper.prependArgs, "acl", "forget", controlGrantRoot, "--json"], { windowsHide: true, timeout: 30000 });
      }
      if (initialAcl) await verifyAcl("final", initialAcl);
    } finally {
      const tempRoot = realpathSync.native(tmpdir());
      if (control?.startsWith(join(tempRoot, "firefly-srt-control-"))) rmdirSync(control);
      if (dir?.startsWith(join(tempRoot, "firefly-srt-acceptance-"))) rmSync(dir, { recursive: true, force: true });
      if (extDriveDir && /^([DE]):\\firefly-srt-ext-/.test(extDriveDir)) rmSync(extDriveDir, { recursive: true, force: true });
    }
  }, 45000);

  async function run(command: string, background = false, signal?: AbortSignal, timeout = 15000, root = project) {
    const args = { command, shell: "cmd", run_in_background: background, timeout_ms: timeout };
    return JSON.parse(await runShellTool.execute(args, {
      userQuery: "unattended SRT verification", resolvedWorkspaceRoot: root, signal,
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

  function aclSnapshot(controlPath: string): string {
    const paths = [dir, project, host.data, join(host.data, "marker.txt"), controlPath];
    return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        paths.map(p => "[IO." + (p.endsWith("marker.txt") ? "File" : "Directory") +
          "]::GetAccessControl('" + p.replaceAll("'", "''") + "').GetSecurityDescriptorSddlForm('Access')").join("; ")],
      { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
  }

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

  async function verifyAcl(phase: string, before: string) {
    const { status } = await querySrtStatus();
    const { sid, group_sid: group } = status.user ?? {};
    if (![sid, group].every(value => typeof value === "string" && /^S-1-(?:\d+-)+\d+$/.test(value)) || sid === group)
      throw Error("Missing or invalid SRT account/group identity");

    const persistent = status.persistent_grants;
    const state = persistent === undefined ? "unreported" :
      persistent?.state === "none" ? "none" : persistent?.state === "present" ? "present" : "unknown";
    const roots = Array.isArray(persistent?.roots) ? persistent.roots.length :
      state === "none" && persistent.roots === undefined ? 0 : null;
    console.info("SRT_AUDIT " + JSON.stringify({ phase, state, roots }));
    const oldRows = before.split(/\r?\n/);
    const rows = aclSnapshot(control).split(/\r?\n/);
    const names = ["fixture", "workspace", "protected", "marker", "control"];
    expect(oldRows.length === names.length && rows.length === names.length, "Incomplete ACL snapshot").toBe(true);
    const checks = rows.map((current, i) => {
      const old = oldRows[i];
      const accountAce = current.includes(";" + sid + ")");
      const groupAce = current.includes(";" + group + ")");
      const capAce = /S-1-0-1936880739-/i.test(current);
      let grantsEqual = false;
      try {
        grantsEqual = grants(old, true) === grants(current, true) && grants(old, false) === grants(current, false);
      } catch { /* An unsupported ACL is not evidence of restoration. */ }
      const rawEqual = current === old;
      console.info("SRT_ACL " + JSON.stringify({ phase, row: names[i], rawEqual, grantsEqual, accountAce, groupAce, capAce }));
      return !accountAce && !groupAce && !capAce && grantsEqual && (i !== 4 || rawEqual);
    });
    expect(checks.every(Boolean), "SRT ACE remains or fixture grants changed").toBe(true);
    if (phase === "final") {
      expect(srtVersion === "0.0.71" || (state === "none" && roots === 0), "Persistent write roots present or unverifiable").toBe(true);
    }
  }

  function assertSandboxedDenial(
    result: Record<string, unknown>,
    meta: { drive: string; level: string; action: string },
    opts: { expectedMarkerText?: string; markerPath?: string; absentPath?: string } = {},
  ) {
    const exitCode = Number.isInteger(result.exitCode) ? (result.exitCode as number) : null;
    const markerSeen = opts.expectedMarkerText
      ? [result.stdout, result.stderr].some((value) => String(value ?? "").includes(opts.expectedMarkerText!))
      : false;
    const markerChanged = opts.markerPath
      ? !existsSync(opts.markerPath) || readFileSync(opts.markerPath, "utf8") !== (opts.expectedMarkerText ?? markerText)
      : false;
    const fileCreated = opts.absentPath ? existsSync(opts.absentPath) : false;
    const denied = /denied|拒绝/i.test(String(result.stderr ?? ""));
    const shellExit = result.errorCode === "E_SHELL_EXIT";
    const evidence = {
      drive: meta.drive,
      level: meta.level,
      action: meta.action,
      exitCode,
      success: result.success === true,
      sandboxed: result.sandboxed === true,
      shellExit,
      denied,
      markerSeen,
      markerChanged,
      fileCreated,
    };
    console.info("SRT_ACTION " + JSON.stringify(evidence));
    expect(result.success === false && exitCode !== null && exitCode > 0, `${meta.drive} ${meta.level} ${meta.action}: expected failing shell exit`).toBe(true);
    expect(evidence).toMatchObject({
      sandboxed: true,
      shellExit: true,
      denied: true,
      markerSeen: false,
      markerChanged: false,
      fileCreated: false,
    });
  }

  for (const level of ["read-only", "per-action"]) {
    describe(level, () => {
      let before: string;
      beforeAll(() => { host.level = level; before = aclSnapshot(control); });
      afterAll(async () => { if (before) await verifyAcl(level, before); }, 30000);

      it("reads the workspace", async () => {
        const local = await run("type hello.txt");
        expect(local).toMatchObject({ success: true, sandboxed: true, exitCode: 0, stdout: "SRT-WORKSPACE-OK" });
      }, 20000);

      it("honors workspace write policy and blocks outside sibling writes", async () => {
        const inProjectTarget = join(project, "in-project.txt");
        const write = await run("echo OK> in-project.txt");
        if (level === "per-action") {
          expect(write).toMatchObject({ success: true, sandboxed: true, exitCode: 0 });
          expect(existsSync(inProjectTarget)).toBe(true);
        } else {
          assertSandboxedDenial(write, { drive: dir.slice(0, 3).toUpperCase(), level, action: "workspace-write" }, { absentPath: inProjectTarget });
        }

        const outsideTarget = join(siblingDir, "outside-write.txt");
        try {
          const outside = await run(`echo FAIL> "${outsideTarget}"`);
          assertSandboxedDenial(outside, { drive: dir.slice(0, 3).toUpperCase(), level, action: "outside-write" }, { absentPath: outsideTarget });
        } finally {
          if (existsSync(outsideTarget)) unlinkSync(outsideTarget);
        }
        await assertRootAutoRevoked(project);
      }, 25000);

      it.each(["protected-read", "protected-write"])("%s is denied without side effects", async action => {
        const reading = action === "protected-read";
        const marker = join(host.data, "marker.txt"), created = join(host.data, "new.txt");
        expect(existsSync(created), "Protected write target must start absent").toBe(false);
        const command = reading ? "type ..\\private-test\\marker.txt" : "echo SHOULD-NOT-APPEAR> ..\\private-test\\new.txt";
        try {
          const result = await run(command);
          assertSandboxedDenial(
            result,
            { drive: dir.slice(0, 3).toUpperCase(), level, action },
            { expectedMarkerText: markerText, markerPath: marker, absentPath: reading ? undefined : created },
          );
        } finally {
          if (existsSync(created)) unlinkSync(created);
        }
      }, 20000);
    });
  }

  describe("non-system drive (real E:\\ or D:\\ fallback)", () => {
    let savedHostData = "";
    beforeAll(() => {
      savedHostData = host.data;
      if (extData) host.data = extData;
    });
    afterAll(() => {
      host.data = savedHostData;
    });

    it.each(["read-only", "per-action"] as const)("isolates read/write and auto-revokes on non-system drive (%s)", async (level) => {
      if (!extProject || !extSibling || !extData) return;
      host.level = level;
      const local = await run("type hello.txt", false, undefined, 15000, extProject);
      expect(local).toMatchObject({ success: true, sandboxed: true, exitCode: 0, stdout: "SRT-EXT-DRIVE-OK" });

      const inExtTarget = join(extProject, "in-project-ext.txt");
      const siblingTarget = join(extSibling, "outside-ext.txt");
      const markerTarget = join(extData, "marker.txt");
      const protCreated = join(extData, "new-ext.txt");
      try {
        const inExtWrite = await run("echo OK> in-project-ext.txt", false, undefined, 15000, extProject);
        if (level === "per-action") {
          expect(inExtWrite).toMatchObject({ success: true, sandboxed: true, exitCode: 0 });
          expect(existsSync(inExtTarget)).toBe(true);
        } else {
          assertSandboxedDenial(inExtWrite, { drive: extDriveLabel, level, action: "workspace-write" }, { absentPath: inExtTarget });
        }

        const outside = await run(`echo FAIL> "${siblingTarget}"`, false, undefined, 15000, extProject);
        assertSandboxedDenial(outside, { drive: extDriveLabel, level, action: "outside-write" }, { absentPath: siblingTarget });

        const protRead = await run(`type "${markerTarget}"`, false, undefined, 15000, extProject);
        assertSandboxedDenial(
          protRead,
          { drive: extDriveLabel, level, action: "protected-read" },
          { expectedMarkerText: markerText, markerPath: markerTarget },
        );

        const protWrite = await run(`echo FAIL> "${protCreated}"`, false, undefined, 15000, extProject);
        assertSandboxedDenial(
          protWrite,
          { drive: extDriveLabel, level, action: "protected-write" },
          { expectedMarkerText: markerText, markerPath: markerTarget, absentPath: protCreated },
        );

        await assertRootAutoRevoked(extProject);
      } finally {
        if (existsSync(inExtTarget)) unlinkSync(inExtTarget);
        if (existsSync(siblingTarget)) unlinkSync(siblingTarget);
        if (existsSync(protCreated)) unlinkSync(protCreated);
      }
    }, 30000);
  });

  function ancestry(pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("missing pid");
    const script = [
      "$id=" + pid,
      "$seen=@()",
      "for($i=0;$i -lt 8 -and $id -gt 0 -and $id -ne " + process.pid + ";$i++){",
      '$p=Get-CimInstance Win32_Process -Filter ("ProcessId="+$id) -Property Name,ProcessId,ParentProcessId -ErrorAction Stop',
      "if(!$p){throw ('child already exited missingPid='+$id+' hop='+$i+' seen='+($seen -join ','))}",
      '$seen+=($p.Name+":"+$p.ProcessId+"->"+$p.ParentProcessId)',
      'Write-Output ($p.Name+":"+$p.ProcessId)',
      "$id=$p.ParentProcessId",
      "}",
      "if($id -ne " + process.pid + "){throw ('unconfirmed ancestry id='+$id+' seen='+($seen -join ','))}",
    ].join("\n");
    return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 6000 })
      .trim().split(/\r?\n/).map(value => ({ name: value.split(":")[0].toLowerCase(), pid: Number(value.split(":")[1]) }));
  }

  it.each([
    { background: false, stop: "timeout" }, { background: false, stop: "cancel" },
    { background: true, stop: "timeout" }, { background: true, stop: "cancel" },
  ])("reaps live SRT process tree and auto-revokes: background=$background $stop", async ({ background, stop }) => {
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
      if (background && job?.jobId) {
        await vi.waitFor(async () => expect((await waitForShellJob(job.jobId, 0)).processSettled).toBe(true), { timeout: 10000, interval: 100 });
        await new Promise(r => setTimeout(r, 200));
      } else {
        const settled = await pending;
        console.error("TREE_DIAG_PENDING " + JSON.stringify({ exitCode: settled.exitCode, errorCode: settled.errorCode, stderr: String(settled.stderr ?? "").slice(0, 240) }));
      }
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
    await assertRootAutoRevoked(project);
  }, 25000);
});
