import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __setSrtWinExeForTest, initSandbox, isSandboxReady, normalizeWinGrantPath } from "../../sandbox/sandbox-exec";
import { runShellTool } from "./run-shell-tool";

const host = vi.hoisted(() => ({ home: "", data: "", level: "per-action", warnLogs: [] as string[] }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => host.home }));
vi.mock("../../../base/storage/storage-context", () => ({
  getStorageContext: () => ({ dataRoot: host.data, configRoot: host.data, sessionRoot: host.data }),
}));
vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => host.data } }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => host.level }));
vi.mock("../../../base/logging/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: (_tag: unknown, msg: unknown) => { host.warnLogs.push(String(msg ?? "")); },
    error: vi.fn(),
  },
  LogTag: { Runtime: "runtime", BuiltinTools: "tools" },
}));

describe.runIf(process.platform === "win32" && process.env.FIREFLY_SRT_STEP1_ACCEPTANCE === "1")(
  "real initialize() failure auto-revocation (zero mock)",
  () => {
    let dir = "";
    let controlGrantRoot = "";
    let restrictedBinDir = "";
    let copiedExe = "";
    let extDir: string | undefined;

    async function querySrtStatus() {
      const sdk = await import("@anthropic-ai/sandbox-runtime");
      const helper = sdk.resolveSrtWin({ path: sdk.VENDORED_SRT_WIN_EXE });
      const res = spawnSync(helper.exe, [...helper.prependArgs, "user", "status"], {
        windowsHide: true, encoding: "utf8", timeout: 10_000,
      });
      if (res.status !== 0) throw Error("SRT user status unavailable");
      return { sdk, helper, status: JSON.parse(res.stdout) };
    }

    function sddlOf(targetPath: string): string {
      return execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command",
          `[IO.Directory]::GetAccessControl('${targetPath.replaceAll("'", "''")}').GetSecurityDescriptorSddlForm('Access')`],
        { windowsHide: true, encoding: "utf8", timeout: 6000 }).trim();
    }

    const failProjects: string[] = [];

    beforeAll(async () => {
      dir = realpathSync.native(mkdtempSync(join(tmpdir(), "firefly-srt-initfail-")));
      host.home = join(dir, "home");
      host.data = join(dir, "private");
      controlGrantRoot = join(dir, "control-root");
      restrictedBinDir = join(dir, "restricted-bin");
      for (const folder of [host.home, host.data, controlGrantRoot, restrictedBinDir]) mkdirSync(folder);

      if (existsSync("E:\\")) {
        extDir = realpathSync.native(mkdtempSync("E:\\firefly-srt-initfail-"));
      }

      const { sdk } = await querySrtStatus();
      const seedScript = [
        'const srt = await import("@anthropic-ai/sandbox-runtime");',
        'const root = process.env.SEED_CONTROL_ROOT;',
        'const srtWin = srt.resolveSrtWin({ path: srt.VENDORED_SRT_WIN_EXE });',
        'await srt.SandboxManager.initialize({',
        '  network: { allowedDomains: [], deniedDomains: [] },',
        '  filesystem: { allowRead: [], allowWrite: [root], denyRead: [], denyWrite: [] },',
        '  windows: { srtWin: { path: srtWin.exe } },',
        '});',
        'await srt.SandboxManager.reset();',
      ].join("\n");
      const seedRes = spawnSync(process.execPath, ["--input-type=module", "-e", seedScript], {
        cwd: process.cwd(),
        env: { ...process.env, SEED_CONTROL_ROOT: controlGrantRoot },
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
      });
      expect(seedRes.status, `seed controlGrantRoot failed: ${seedRes.stderr}`).toBe(0);

      copiedExe = join(restrictedBinDir, "srt-win.exe");
      copyFileSync(sdk.VENDORED_SRT_WIN_EXE, copiedExe);
      const currentPrincipal = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      const aclRes = spawnSync("icacls", [
        restrictedBinDir,
        "/inheritance:r",
        "/grant:r", `${currentPrincipal}:(OI)(CI)F`,
        "Administrators:(OI)(CI)F",
        "SYSTEM:(OI)(CI)F",
      ], { windowsHide: true, encoding: "utf8" });
      expect(aclRes.status, `icacls failed: ${aclRes.stderr}`).toBe(0);

      await initSandbox();
    });

    afterAll(async () => {
      __setSrtWinExeForTest(undefined);
      try {
        const { helper } = await querySrtStatus();
        spawnSync(helper.exe, [...helper.prependArgs, "acl", "forget", controlGrantRoot, "--json"], {
          windowsHide: true, timeout: 30_000,
        });
      } finally {
        if (restrictedBinDir && existsSync(restrictedBinDir)) {
          spawnSync("icacls", [restrictedBinDir, "/grant", "Administrators:(OI)(CI)F"], { windowsHide: true });
        }
        if (dir) rmSync(dir, { recursive: true, force: true });
        if (extDir) rmSync(extDir, { recursive: true, force: true });
      }
    }, 30_000);

    it.each(["C", "E"] as const)(
      "automatically revokes newly granted root when real verifyWindowsWfpEgress fails on %s:",
      async (drive) => {
        if (drive === "E" && !extDir) return;
        const parent = drive === "E" ? extDir! : dir;
        const failProject = join(parent, `fail-ws-${drive}`);
        mkdirSync(failProject, { recursive: true });
        writeFileSync(join(failProject, "hello.txt"), "INIT-FAIL-TEST");
        const sideEffect = join(failProject, "side-effect.txt");
        host.warnLogs.length = 0;

        // Switch to copied srt-win.exe in directory unreadable by srt-sandbox:
        // grantWindowsAclPersistent succeeds, then real verifyWindowsWfpEgress throws wfp_verify_unparseable.
        __setSrtWinExeForTest(copiedExe);
        try {
          const args = { command: "echo SHOULD-NOT-RUN> side-effect.txt", shell: "cmd" };
          const raw = await runShellTool.execute(args, {
            userQuery: "init fail auto-revoke verification",
            resolvedWorkspaceRoot: failProject,
            fileAccessLevel: "per-action",
            authorizedToolCall: { toolId: "run_shell", approvalRequired: true, args },
          });
          const res = JSON.parse(raw);
          expect(res).toMatchObject({ success: false, sandboxed: false, errorCode: "E_SHELL_REJECTED" });
          expect(existsSync(sideEffect)).toBe(false);
          expect(host.warnLogs.some((line) => line.includes("code=wfp_verify_unparseable"))).toBe(true);

          const { status } = await querySrtStatus();
          const { sid, group_sid: group } = status.user ?? {};
          const failNorm = normalizeWinGrantPath(failProject);
          const roots = (status.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
          const pending = (status.persistent_grants?.pending ?? []).map((r: string) => normalizeWinGrantPath(r));
          expect(roots.includes(failNorm)).toBe(false);
          expect(pending.includes(failNorm)).toBe(false);
          expect(roots.includes(normalizeWinGrantPath(controlGrantRoot))).toBe(true);

          const sddl = sddlOf(failProject);
          expect(sddl.includes(`;${sid})`)).toBe(false);
          expect(sddl.includes(`;${group})`)).toBe(false);
          expect(/S-1-0-1936880739-/i.test(sddl)).toBe(false);
          failProjects.push(failProject);
        } finally {
          __setSrtWinExeForTest(undefined);
        }
      },
      45_000,
    );

    it(
      "recovers cleanly on both C: and E: after real initialize() failures without poisoning sandbox state",
      async () => {
        expect(failProjects.length).toBeGreaterThanOrEqual(extDir ? 2 : 1);
        expect(isSandboxReady()).toBe(true);

        for (const failProject of failProjects) {
          const recoveryArgs = { command: "type hello.txt", shell: "cmd" };
          const recovery = JSON.parse(await runShellTool.execute(recoveryArgs, {
            userQuery: "verify recovery after init failure",
            resolvedWorkspaceRoot: failProject,
            fileAccessLevel: "per-action",
            authorizedToolCall: { toolId: "run_shell", approvalRequired: true, args: recoveryArgs },
          }));
          expect(recovery).toMatchObject({ success: true, sandboxed: true, exitCode: 0, stdout: "INIT-FAIL-TEST" });

          const { status: postStatus } = await querySrtStatus();
          const postRoots = (postStatus.persistent_grants?.roots ?? []).map((r: string) => normalizeWinGrantPath(r));
          expect(postRoots.includes(normalizeWinGrantPath(failProject))).toBe(false);
          expect(postRoots.includes(normalizeWinGrantPath(controlGrantRoot))).toBe(true);
        }
      },
      45_000,
    );
  },
);
