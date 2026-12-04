import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));
vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));
import { createWorkspaceHandleBridge, workspaceHelperPath } from "./workspace-handle";
import type { StrictWorkspacePolicy, ToolContext } from "../../tooling/registry/tool-context";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-native-integration-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const context = (level: ToolContext["fileAccessLevel"]): ToolContext => ({
  userQuery: "three-level",
  resolvedWorkspaceRoot: root,
  fileAccessLevel: level,
});

function nativeRootIdentity(dir: string) {
  const info = fs.statSync(dir, { bigint: true });
  return {
    deviceId: info.dev.toString(16).padStart(32, "0"),
    fileId: info.ino.toString(16).padStart(32, "0"),
  };
}

function strictContext(dir: string, overrides: Partial<StrictWorkspacePolicy> = {}): ToolContext {
  return {
    userQuery: "strict-integration",
    resolvedWorkspaceRoot: dir,
    fileAccessLevel: "per-action",
    permissionMode: "normal",
    strictWorkspacePolicy: {
      taskId: "wa-int-1",
      runId: "run-int-1",
      grantId: "grant-int-1",
      grantGeneration: 1,
      rootPath: dir,
      rootIdentity: nativeRootIdentity(dir),
      policyVersion: "workspace-auto-v1",
      allowedToolIds: new Set(["read_file", "write_file", "apply_patch"]),
      allowReplay: false,
      isGrantActive: () => true,
      ...overrides,
    },
  };
}

function requireOrSkipHelper(skip: (reason: string) => never): string {
  if (process.platform !== "win32") skip("Windows-only native workspace helper test");
  const binary = workspaceHelperPath({ isPackaged: false, getAppPath: () => process.cwd() }, "");
  if (!fs.existsSync(binary)) {
    if (process.env.FIREFLY_REQUIRE_WORKSPACE_HELPER === "1") {
      throw new Error(`Required native workspace helper not found at ${binary}`);
    }
    skip("firefly-workspace.exe not built; run pnpm run build:workspace-helper");
  }
  return binary;
}

it("does not route read-only, per-action, or full through the workspace helper", async () => {
  const b = createWorkspaceHandleBridge();
  const file = path.join(root, "file.txt");
  fs.writeFileSync(file, "original");
  for (const level of ["read-only", "per-action", "full"] as const) {
    expect(await b.readFile(file, context(level), 100)).toBeUndefined();
  }
  await expect(b.withWrite(file, context("read-only"), false, async () => "unreachable"))
    .rejects.toMatchObject({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" });
  expect(await b.withWrite(file, context("per-action"), false, async lease => lease ?? "direct")).toBe("direct");
  expect(await b.withWrite(file, context("full"), false, async lease => lease ?? "direct")).toBe("direct");
});

it("resolves the packaged resources/bin helper path without using an asar path", () => {
  const resources = path.join(root, "resources");
  const binary = workspaceHelperPath({ isPackaged: true, getAppPath: () => { throw Error("asar must not be used"); } }, resources);
  expect(binary).toBe(path.join(resources, "bin", "firefly-workspace.exe"));
});

it("executes strict v2 readFile, withWrite, and withPatchBatch (add/update/delete/move) through the real native helper", async (t) => {
  requireOrSkipHelper(t.skip);
  const b = createWorkspaceHandleBridge();
  const ctx = strictContext(root);

  const note = path.join(root, "note.txt");
  fs.writeFileSync(note, "initial-bytes", "utf8");
  const readSnap = await b.readFile(note, ctx, 1024);
  expect(readSnap?.exists).toBe(true);
  expect(readSnap?.bytes?.toString("utf8")).toBe("initial-bytes");

  const written = await b.withWrite(note, ctx, false, async (lease) => {
    expect(lease?.before.bytes?.toString("utf8")).toBe("initial-bytes");
    return lease!.commit(Buffer.from("updated-bytes", "utf8"), "replace");
  });
  expect(written.bytes?.toString("utf8")).toBe("updated-bytes");
  expect(fs.readFileSync(note, "utf8")).toBe("updated-bytes");

  const toAdd = path.join(root, "nested", "added.txt");
  const toUpdate = path.join(root, "edit.txt");
  const toDelete = path.join(root, "old.txt");
  const toMoveSrc = path.join(root, "move-src.txt");
  const toMoveDst = path.join(root, "moved", "move-dst.txt");
  fs.writeFileSync(toUpdate, "before-edit", "utf8");
  fs.writeFileSync(toDelete, "delete-me", "utf8");
  fs.writeFileSync(toMoveSrc, "move-before", "utf8");

  const receipts = await b.withPatchBatch([
    { op: "add", path: toAdd, createParents: true },
    { op: "update", path: toUpdate },
    { op: "delete", path: toDelete },
    { op: "move", path: toMoveSrc, destinationPath: toMoveDst, createParents: true },
  ], ctx, async (lease) => {
    expect(lease?.items).toHaveLength(4);
    const out = [];
    out.push(await lease!.commitItem(0, Buffer.from("added-content", "utf8")));
    out.push(await lease!.commitItem(1, Buffer.from("after-edit", "utf8")));
    out.push(await lease!.commitItem(2, null));
    out.push(await lease!.commitItem(3, Buffer.from("move-after", "utf8")));
    return out;
  });

  expect(receipts.map(r => ({ index: r.index, op: r.op, status: r.status }))).toEqual([
    { index: 0, op: "add", status: "committed" },
    { index: 1, op: "update", status: "committed" },
    { index: 2, op: "delete", status: "committed" },
    { index: 3, op: "move", status: "committed" },
  ]);
  expect(fs.readFileSync(toAdd, "utf8")).toBe("added-content");
  expect(fs.readFileSync(toUpdate, "utf8")).toBe("after-edit");
  expect(fs.existsSync(toDelete)).toBe(false);
  expect(fs.existsSync(toMoveSrc)).toBe(false);
  expect(fs.readFileSync(toMoveDst, "utf8")).toBe("move-after");
});

it("rejects mismatched or deleted root in strict v2 mode via the real native helper with zero target I/O", async (t) => {
  requireOrSkipHelper(t.skip);
  const b = createWorkspaceHandleBridge();
  const targetFile = path.join(root, "secret.txt");
  fs.writeFileSync(targetFile, "untouched", "utf8");

  const realId = nativeRootIdentity(root);
  const wrongId = { deviceId: realId.deviceId, fileId: realId.fileId.slice(0, 31) + (realId.fileId.endsWith("0") ? "1" : "0") };
  await expect(b.readFile(targetFile, strictContext(root, { rootIdentity: wrongId }), 1024))
    .rejects.toMatchObject({ code: "E_WORKSPACE_ROOT_MISMATCH", reason: "root-identity-mismatch" });

  const missingRoot = path.join(root, "deleted-root");
  const missingCtx: ToolContext = {
    userQuery: "missing-root",
    resolvedWorkspaceRoot: missingRoot,
    fileAccessLevel: "per-action",
    permissionMode: "normal",
    strictWorkspacePolicy: {
      taskId: "wa-int-2",
      runId: "run-int-2",
      grantId: "grant-int-2",
      grantGeneration: 1,
      rootPath: missingRoot,
      rootIdentity: realId,
      policyVersion: "workspace-auto-v1",
      allowedToolIds: new Set(["read_file"]),
      allowReplay: false,
      isGrantActive: () => true,
    },
  };
  await expect(b.readFile(path.join(missingRoot, "a.txt"), missingCtx, 1024))
    .rejects.toMatchObject({ code: "E_WORKSPACE_ROOT_MISSING", reason: "root-missing" });
  expect(fs.existsSync(missingRoot)).toBe(false);
});
