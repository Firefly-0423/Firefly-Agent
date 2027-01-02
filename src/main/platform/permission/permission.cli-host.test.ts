import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { profileDir, cleanup } = await vi.hoisted(async () => {
  const f = await vi.importActual<typeof import("node:fs")>("node:fs");
  const o = await import("node:os");
  const p = await import("node:path");
  const dir = f.mkdtempSync(p.join(o.tmpdir(), "ff-perm-cli-host-"));
  return { profileDir: dir, cleanup: () => f.rmSync(dir, { recursive: true, force: true }) };
});

vi.mock("electron", () => ({
  app: { getPath: () => profileDir },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

import {
  answerApproval,
  cancelPendingApprovalsForRun,
  checkPermission,
  enterSessionOnlyPermissionMode,
  getCurrentLevel,
  isPermissionPersistenceEnabled,
  registerHeadlessApprovalTransport,
  requestApproval,
  restoreDiskPermissionMode,
  setCurrentLevel,
  type ApprovalRequest,
  type ApprovalSettledPayload,
} from "./permission";

afterAll(cleanup);

const desktopLevelFile = path.join(profileDir, "agent-permission.json");

describe("CLI session-only permission mode and headless approval transport", () => {
  let unregister: (() => void) | null = null;

  beforeEach(() => {
    restoreDiskPermissionMode();
    fs.writeFileSync(desktopLevelFile, JSON.stringify({ level: "full" }, null, 2), "utf8");
  });

  afterEach(() => {
    unregister?.();
    unregister = null;
    cancelPendingApprovalsForRun("cli-run-1");
    restoreDiskPermissionMode();
  });

  it("defaults CLI sessions to read-only and never modifies desktop agent-permission.json on level changes", async () => {
    const beforeBytes = fs.readFileSync(desktopLevelFile, "utf8");

    enterSessionOnlyPermissionMode("read-only");
    expect(isPermissionPersistenceEnabled()).toBe(false);
    expect(getCurrentLevel()).toBe("read-only");

    // 默认只读：写文件直接被拒
    const writeCheck = await checkPermission({
      toolId: "write_file",
      toolName: "Write File",
      toolDescription: "write",
      args: { path: "D:/tmp/a.txt" },
      risk: "fs-write",
      runId: "cli-run-1",
    });
    expect(writeCheck.allowed).toBe(false);

    // 临时切换为 per-action 和 full，仅对本次 CLI 会话生效，磁盘文件逐字节不变
    setCurrentLevel("per-action");
    expect(getCurrentLevel()).toBe("per-action");
    setCurrentLevel("full");
    expect(getCurrentLevel()).toBe("full");

    const afterBytes = fs.readFileSync(desktopLevelFile, "utf8");
    expect(afterBytes).toBe(beforeBytes);
    expect(JSON.parse(afterBytes)).toEqual({ level: "full" });
  });

  it("delivers real approval cards over headless transport without any BrowserWindow and settles allow, deny, and cancel", async () => {
    const requests: ApprovalRequest[] = [];
    const settled: ApprovalSettledPayload[] = [];
    unregister = registerHeadlessApprovalTransport({
      onRequest: (card) => requests.push(card),
      onSettled: (payload) => settled.push(payload),
    });

    // 1. 允许路径
    const pAllow = requestApproval({
      toolId: "write_file",
      toolName: "Write File",
      toolDescription: "write",
      args: { path: "D:/tmp/a.txt" },
      risk: "fs-write",
      runId: "cli-run-1",
    });
    expect(requests).toHaveLength(1);
    expect(answerApproval(requests[0].id, true)).toBe(true);
    expect(await pAllow).toBe(true);
    expect(settled[0]).toEqual({ id: requests[0].id, runId: "cli-run-1", reason: "answered" });

    // 2. 拒绝路径
    const pDeny = requestApproval({
      toolId: "write_file",
      toolName: "Write File",
      toolDescription: "write",
      args: { path: "D:/tmp/b.txt" },
      risk: "fs-write",
      runId: "cli-run-1",
    });
    expect(requests).toHaveLength(2);
    expect(answerApproval(requests[1].id, false)).toBe(true);
    expect(await pDeny).toBe(false);

    // 3. 取消路径
    const pCancel = requestApproval({
      toolId: "write_file",
      toolName: "Write File",
      toolDescription: "write",
      args: { path: "D:/tmp/c.txt" },
      risk: "fs-write",
      runId: "cli-run-1",
    }).catch((err: Error) => err.name);
    expect(requests).toHaveLength(3);
    cancelPendingApprovalsForRun("cli-run-1");
    expect(await pCancel).toBe("AbortError");
    expect(settled[2]).toEqual({ id: requests[2].id, runId: "cli-run-1", reason: "cancelled" });

    // 4. 注销 transport 后无窗口回归自动拒绝
    unregister();
    unregister = null;
    const pNoWindow = await requestApproval({
      toolId: "write_file",
      toolName: "Write File",
      toolDescription: "write",
      args: { path: "D:/tmp/d.txt" },
      risk: "fs-write",
      runId: "cli-run-1",
    });
    expect(pNoWindow).toBe(false);
  });
});
