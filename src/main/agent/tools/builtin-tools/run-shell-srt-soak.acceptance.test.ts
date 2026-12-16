import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSandbox, isSandboxReady, normalizeWinGrantPath } from "../../sandbox/sandbox-exec";
import { disposeAllShellJobs } from "./shell-job-manager";
import { runShellTool } from "./run-shell-tool";

const host = vi.hoisted(() => ({ home: "", data: "", level: "per-action" as "per-action" | "read-only" }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => host.home }));
vi.mock("../../../base/storage/storage-context", () => ({
  getStorageContext: () => ({ dataRoot: host.data, configRoot: host.data, sessionRoot: host.data }),
}));
vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => host.data } }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => host.level }));
vi.mock("../../../base/logging/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  LogTag: { Runtime: "runtime", BuiltinTools: "tools" },
}));

describe.runIf(process.platform === "win32" && process.env.FIREFLY_SRT_SOAK_ACCEPTANCE === "1")(
  "500-iteration Windows SRT handle & process-tree soak",
  () => {
    let dir = "";
    let soakProject = "";
    let controlGrantRoot = "";

    function sampleHandleCount(): number {
      const out = execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${process.pid}).HandleCount`],
        { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
      return Number(out);
    }

    function ancestry(pid: number) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("missing pid");
      const script = [
        "$id=" + pid,
        "$seen=@()",
        "for($i=0;$i -lt 8 -and $id -gt 0 -and $id -ne " + process.pid + ";$i++){",
        "$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$id) -Property Name,ProcessId,ParentProcessId -ErrorAction Stop",
        "if(!$p){throw ('child already exited missingPid='+$id+' hop='+$i+' seen='+($seen -join ','))}",
        "$seen+=($p.Name+':'+$p.ProcessId+'->'+$p.ParentProcessId)",
        "Write-Output ($p.Name+':'+$p.ProcessId)",
        "$id=$p.ParentProcessId",
        "}",
        "if($id -ne " + process.pid + "){throw ('unconfirmed ancestry id='+$id+' seen='+($seen -join ','))}",
      ].join("\n");
      return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 6000 })
        .trim().split(/\r?\n/).map(value => ({ name: value.split(":")[0].toLowerCase(), pid: Number(value.split(":")[1]) }));
    }

    async function querySrtStatus() {
      const sdk = await import("@anthropic-ai/sandbox-runtime");
      const helper = sdk.resolveSrtWin({ path: sdk.VENDORED_SRT_WIN_EXE });
      const res = spawnSync(helper.exe, [...helper.prependArgs, "user", "status"], {
        windowsHide: true, encoding: "utf8", timeout: 10_000,
      });
      if (res.status !== 0) throw Error("SRT user status unavailable");
      return { sdk, helper, status: JSON.parse(res.stdout) };
    }

    beforeAll(async () => {
      dir = realpathSync.native(mkdtempSync(join(tmpdir(), "firefly-srt-soak-")));
      host.home = join(dir, "home");
      host.data = join(dir, "private");
      soakProject = join(dir, "soak-ws");
      controlGrantRoot = join(dir, "control-root");
      for (const folder of [host.home, host.data, soakProject, controlGrantRoot]) mkdirSync(folder);
      writeFileSync(join(soakProject, "hello.txt"), "SOAK-OK");

      const { sdk, helper } = await querySrtStatus();
      await sdk.SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { allowRead: [], allowWrite: [controlGrantRoot], denyRead: [], denyWrite: [] },
        windows: { srtWin: { path: helper.exe } },
      });
      await sdk.SandboxManager.reset();
      await initSandbox();
    });

    afterAll(async () => {
      try {
        disposeAllShellJobs();
        const { helper } = await querySrtStatus();
        spawnSync(helper.exe, [...helper.prependArgs, "acl", "forget", controlGrantRoot, "--json"], {
          windowsHide: true, timeout: 30_000,
        });
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it("completes 500 restricted commands (480 ok + 10 timeout + 10 cancel) with zero handle/grant/process leak", async () => {
      let warmup10Handles = 0;
      const samples: Array<{ iter: number; handles: number }> = [];

      const execOne = async (command: string, level: "per-action" | "read-only", signal?: AbortSignal, timeoutMs = 15_000) => {
        host.level = level;
        const args = { command, shell: "cmd", timeout_ms: timeoutMs };
        return JSON.parse(await runShellTool.execute(args, {
          userQuery: "500-iteration soak",
          resolvedWorkspaceRoot: soakProject,
          signal,
          fileAccessLevel: level,
          authorizedToolCall: { toolId: "run_shell", approvalRequired: true, args },
        }));
      };

      // 480 normal commands (alternating per-action and read-only)
      for (let i = 1; i <= 480; i++) {
        const level = i % 2 === 0 ? "per-action" : "read-only";
        const res = await execOne(i % 2 === 0 ? "echo OK" : "type hello.txt", level);
        expect(res.success, `iter ${i} failed: ${res.stderr}`).toBe(true);
        expect(res.sandboxed).toBe(true);
        if (i === 10) {
          warmup10Handles = sampleHandleCount();
          samples.push({ iter: i, handles: warmup10Handles });
        } else if (i % 100 === 0) {
          samples.push({ iter: i, handles: sampleHandleCount() });
        }
      }

      let timeoutVerified = 0;
      let cancelVerified = 0;
      let maxLiveChainDepth = 0;

      // 10 timeouts with per-iteration live process-tree capture & ESRCH reap assertion
      for (let i = 481; i <= 490; i++) {
        const markerName = `pid-${i}.txt`;
        const markerPath = join(soakProject, markerName);
        if (existsSync(markerPath)) unlinkSync(markerPath);
        const cmd = `powershell.exe -NoProfile -NonInteractive -Command "[IO.File]::WriteAllText('${markerName}',[string]$PID); Start-Sleep -Seconds 25"`;
        const pending = execOne(cmd, "per-action", undefined, 5500);
        try {
          await vi.waitFor(() => expect(readFileSync(markerPath, "utf8")).toMatch(/^\d+$/), { timeout: 4500, interval: 50 });
          const chain = ancestry(Number(readFileSync(markerPath, "utf8")));
          expect(chain[0]?.name).toBe("powershell.exe");
          expect(chain.some((p) => p.name === "srt-win.exe")).toBe(true);
          if (chain.length > maxLiveChainDepth) maxLiveChainDepth = chain.length;
          const res = await pending;
          expect(res).toMatchObject({ success: false, errorCode: "E_TOOL_TIMEOUT", sandboxed: true });
          for (const node of chain) {
            expect(() => process.kill(node.pid, 0), `timeout iter ${i} leaked ${node.name}:${node.pid}`).toThrow(expect.objectContaining({ code: "ESRCH" }));
          }
          timeoutVerified++;
        } finally {
          await pending.catch(() => undefined);
          if (existsSync(markerPath)) unlinkSync(markerPath);
        }
      }
      samples.push({ iter: 490, handles: sampleHandleCount() });

      // 10 cancellations with per-iteration live process-tree capture & ESRCH reap assertion
      for (let i = 491; i <= 500; i++) {
        const markerName = `pid-${i}.txt`;
        const markerPath = join(soakProject, markerName);
        if (existsSync(markerPath)) unlinkSync(markerPath);
        const ctrl = new AbortController();
        const cmd = `powershell.exe -NoProfile -NonInteractive -Command "[IO.File]::WriteAllText('${markerName}',[string]$PID); Start-Sleep -Seconds 25"`;
        const pending = execOne(cmd, "per-action", ctrl.signal, 15_000);
        try {
          await vi.waitFor(() => expect(readFileSync(markerPath, "utf8")).toMatch(/^\d+$/), { timeout: 6000, interval: 50 });
          const chain = ancestry(Number(readFileSync(markerPath, "utf8")));
          expect(chain[0]?.name).toBe("powershell.exe");
          expect(chain.some((p) => p.name === "srt-win.exe")).toBe(true);
          if (chain.length > maxLiveChainDepth) maxLiveChainDepth = chain.length;
          ctrl.abort();
          const res = await pending;
          expect(res).toMatchObject({ success: false, errorCode: "E_ABORTED", sandboxed: true });
          for (const node of chain) {
            expect(() => process.kill(node.pid, 0), `cancel iter ${i} leaked ${node.name}:${node.pid}`).toThrow(expect.objectContaining({ code: "ESRCH" }));
          }
          cancelVerified++;
        } finally {
          ctrl.abort();
          await pending.catch(() => undefined);
          if (existsSync(markerPath)) unlinkSync(markerPath);
        }
      }

      console.info("SOAK_TREE_REAP " + JSON.stringify({ timeoutVerified, cancelVerified, maxLiveChainDepth, allPidsReaped: true }));

      await new Promise((r) => setTimeout(r, 500));
      const finalHandles = sampleHandleCount();
      samples.push({ iter: 500, handles: finalHandles });
      const handleDelta = finalHandles - warmup10Handles;
      console.info("SOAK_SAMPLE " + JSON.stringify({ warmup10Handles, finalHandles, handleDelta, samples }));

      expect(handleDelta, `Host handle leak detected: delta=${handleDelta}`).toBeLessThanOrEqual(40);
      expect(isSandboxReady()).toBe(true);

      // Verify zero leftover srt-win.exe processes
      const liveSrt = execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", "@(Get-Process -Name 'srt-win' -ErrorAction SilentlyContinue).Count"],
        { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
      expect(Number(liveSrt)).toBe(0);

      // Verify auto-revocation & control root integrity
      const { status } = await querySrtStatus();
      const { sid, group_sid: group } = status.user ?? {};
      const soakNorm = normalizeWinGrantPath(soakProject);
      const roots = (status.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
      const pending = (status.persistent_grants?.pending ?? []).map((r: string) => normalizeWinGrantPath(r));
      expect(roots.includes(soakNorm)).toBe(false);
      expect(pending.includes(soakNorm)).toBe(false);
      expect(roots.includes(normalizeWinGrantPath(controlGrantRoot))).toBe(true);

      const sddl = execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command",
          `[IO.Directory]::GetAccessControl('${soakProject.replaceAll("'", "''")}').GetSecurityDescriptorSddlForm('Access')`],
        { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
      expect(sddl.includes(`;${sid})`)).toBe(false);
      expect(sddl.includes(`;${group})`)).toBe(false);
      expect(/S-1-0-1936880739-/i.test(sddl)).toBe(false);
      expect(existsSync(soakProject)).toBe(true);
    }, 720_000);
  },
);
