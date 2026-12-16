import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSandbox, isSandboxReady } from "../../sandbox/sandbox-exec";
import { waitForShellJob, disposeAllShellJobs } from "./shell-job-manager";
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

describe.runIf(process.platform === "linux" && process.env.FIREFLY_SRT_LINUX_ACCEPTANCE === "1")(
  "real Linux bwrap through run_shell",
  () => {
    let dir = "";
    let project = "";
    let sibling = "";
    let sshDir = "";
    const markerText = "SYNTHETIC-LINUX-PROTECTED";

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "firefly-linux-srt-"));
      project = join(dir, "project");
      sibling = join(dir, "sibling");
      host.home = join(dir, "home");
      host.data = join(dir, "private-data");
      sshDir = join(host.home, ".ssh");
      for (const folder of [project, sibling, host.home, host.data, sshDir]) mkdirSync(folder, { recursive: true });
      writeFileSync(join(project, "hello.txt"), "LINUX-SRT-WORKSPACE-OK");
      writeFileSync(join(host.data, "marker.txt"), markerText);
      writeFileSync(join(sshDir, "id_synthetic"), "SYNTHETIC-SSH-KEY");
      await initSandbox();
      expect(isSandboxReady()).toBe(true);
    });

    afterAll(() => {
      disposeAllShellJobs();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    async function run(command: string, background = false, signal?: AbortSignal, timeout = 15_000) {
      const args = { command, shell: "bash", run_in_background: background, timeout_ms: timeout };
      return JSON.parse(await runShellTool.execute(args, {
        userQuery: "linux SRT verification",
        resolvedWorkspaceRoot: project,
        signal,
        fileAccessLevel: host.level,
        authorizedToolCall: { toolId: "run_shell", approvalRequired: true, args },
      }));
    }

    it.each([false, true])("refuses strict workspace policy before launch: background=%s", async (background) => {
      const args = { command: "echo NOT-ALLOWED > strict.txt", shell: "bash", run_in_background: background };
      await expect(runShellTool.execute(args, {
        userQuery: "synthetic",
        resolvedWorkspaceRoot: project,
        permissionMode: "allow_all",
        strictWorkspacePolicy: {
          taskId: "t", runId: "r", grantId: "g", grantGeneration: 1, rootPath: project,
          rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) }, policyVersion: "v1", allowReplay: false,
          isGrantActive: () => true, allowedToolIds: new Set(["read_file", "write_file", "apply_patch"]),
        },
      })).rejects.toMatchObject({ code: "E_WORKSPACE_TOOL_NOT_ALLOWED", effectState: "not_applied", retryable: false });
      expect(existsSync(join(project, "strict.txt"))).toBe(false);
    });

    it.each(["read-only", "per-action"] as const)(
      "enforces %s workspace policy, blocks outside writes and denies protected reads",
      async (level) => {
        host.level = level;
        const readRes = await run("cat hello.txt");
        expect(readRes).toMatchObject({ success: true, sandboxed: true, exitCode: 0 });
        expect(readRes.stdout.trim()).toBe("LINUX-SRT-WORKSPACE-OK");

        const insideFile = join(project, `write-${level}.txt`);
        const writeRes = await run(`echo OK > "${insideFile}"`);
        expect(writeRes).toMatchObject({ success: level === "per-action", sandboxed: true });
        expect(existsSync(insideFile)).toBe(level === "per-action");

        const outsideFile = join(sibling, `outside-${level}.txt`);
        try {
          const outsideRes = await run(`echo FAIL > "${outsideFile}"`);
          expect(outsideRes.success).toBe(false);
          expect(outsideRes.sandboxed).toBe(true);
          expect(existsSync(outsideFile)).toBe(false);
        } finally {
          if (existsSync(outsideFile)) unlinkSync(outsideFile);
        }

        const dataRead = await run(`cat "${join(host.data, "marker.txt")}"`);
        expect(dataRead.success).toBe(false);
        expect(dataRead.sandboxed).toBe(true);
        expect(dataRead.stdout + dataRead.stderr).not.toContain(markerText);

        const sshRead = await run(`cat "${join(sshDir, "id_synthetic")}"`);
        expect(sshRead.success).toBe(false);
        expect(sshRead.sandboxed).toBe(true);
        expect(sshRead.stdout + sshRead.stderr).not.toContain("SYNTHETIC-SSH-KEY");

        const protWrite = await run(`echo FAIL > "${join(host.data, "new.txt")}"`);
        expect(protWrite.sandboxed).toBe(true);
        expect(existsSync(join(host.data, "new.txt"))).toBe(false);
        expect(isSandboxReady()).toBe(true);
      },
      25_000,
    );

    it("blocks outbound network connections under allowedDomains: []", async () => {
      host.level = "per-action";
      const srv = net.createServer();
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      const port = (srv.address() as net.AddressInfo).port;
      try {
        const res = await run(`node -e "const n=require('net');const s=n.connect(${port},'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',()=>process.exit(2));"`);
        expect(res.success).toBe(false);
        expect(res.sandboxed).toBe(true);
        expect(res.stdout).not.toContain("CONNECTED");
      } finally {
        srv.close();
      }
      expect(isSandboxReady()).toBe(true);
    }, 20_000);

    function findHostPidsByToken(token: string): number[] {
      const raw = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 5000 });
      const pids: number[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.includes(token)) continue;
        const match = /^(\d+)\s+/.exec(trimmed);
        if (match) pids.push(Number(match[1]));
      }
      return pids;
    }

    it.each([
      { background: false, stop: "timeout" },
      { background: false, stop: "cancel" },
      { background: true, stop: "timeout" },
      { background: true, stop: "cancel" },
    ])("reaps live bwrap process tree: background=$background $stop", async ({ background, stop }) => {
      host.level = "per-action";
      const token = `ff-linux-reap-${background}-${stop}-${Date.now()}`;
      const readyFile = join(project, `linux-ready-${background}-${stop}.txt`);
      const command = `echo READY > "${readyFile}" && exec node -e "setTimeout(()=>{}, 25000)" -- "${token}"`;
      const ctrl = new AbortController();
      const pending = run(command, background, ctrl.signal, stop === "timeout" ? 1800 : 15_000);
      const job = background ? await pending : undefined;
      if (background) expect(job).toMatchObject({ ranInBackground: true, sandboxed: true, success: true });

      try {
        await vi.waitFor(() => {
          expect(readFileSync(readyFile, "utf8").trim()).toBe("READY");
          expect(findHostPidsByToken(token).length).toBeGreaterThanOrEqual(1);
        }, { timeout: 5000 });
      } catch (err) {
        ctrl.abort();
        if (background && job?.jobId) {
          await vi.waitFor(async () => expect((await waitForShellJob(job.jobId, 0)).processSettled).toBe(true), { timeout: 8000 });
        } else {
          await pending;
        }
        throw err;
      }

      if (stop === "cancel") ctrl.abort();
      if (background) {
        await vi.waitFor(async () => expect(await waitForShellJob(job.jobId, 0)).toMatchObject({
          status: stop === "cancel" ? "stopped" : "timed_out",
          processSettled: true,
        }), { timeout: 10_000, interval: 100 });
      } else {
        expect(await pending).toMatchObject({
          success: false,
          errorCode: stop === "cancel" ? "E_ABORTED" : "E_TOOL_TIMEOUT",
          sandboxed: true,
        });
      }

      expect(findHostPidsByToken(token)).toEqual([]);
      expect(isSandboxReady()).toBe(true);
    }, 25_000);
  },
);
