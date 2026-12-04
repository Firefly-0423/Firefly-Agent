import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertWorkspaceBoundary, assertWorkspacePathFallback, workspaceRestriction } from "./workspace-boundary";
import { readWorkspaceReviewSource } from "../review/workspace-review-source";
import { enterPlanDiscussing, resetPlanSessionsForTest } from "./plan-mode";
import type { StrictWorkspacePolicy, ToolContext } from "../../tooling/registry/tool-context";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";

const live = vi.hoisted(() => ({ level: "full" as AgentFileAccessLevel }));
vi.mock("../../platform/permission/permission", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/permission/permission")>(),
  getCurrentLevel: () => live.level,
}));

beforeEach(() => {
  live.level = "full";
  resetPlanSessionsForTest();
});

function strictPolicy(overrides: Partial<StrictWorkspacePolicy> = {}): StrictWorkspacePolicy {
  return {
    taskId: "wa-task-1",
    runId: "run-1",
    grantId: "grant-1",
    grantGeneration: 1,
    rootPath: "C:\\workspace",
    rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
    policyVersion: "workspace-auto-v1",
    allowedToolIds: new Set(["read_file", "write_file", "apply_patch"]),
    allowReplay: false,
    isGrantActive: () => true,
    ...overrides,
  };
}

describe("three-level workspace boundary check", () => {
  const ctx = (level?: AgentFileAccessLevel, extra: Partial<ToolContext> = {}): ToolContext => ({
    userQuery: "boundary",
    ...(level ? { fileAccessLevel: level } : {}),
    ...extra,
  });

  it("denies writes under read-only snapshot or live read-only level", () => {
    expect(() => assertWorkspaceBoundary("/tmp/a.txt", "write", ctx("read-only")))
      .toThrowError(expect.objectContaining({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" }));

    live.level = "read-only";
    expect(() => assertWorkspaceBoundary("/tmp/a.txt", "write", ctx("full")))
      .toThrowError(expect.objectContaining({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" }));
  });

  it("preserves unknown effectState when fallback catches read-only write denial", () => {
    expect(() => assertWorkspacePathFallback("/tmp/a.txt", "write", ctx("read-only"), "unknown"))
      .toThrowError(expect.objectContaining({ code: "E_FILESYSTEM_READ_ONLY", effectState: "unknown" }));
  });

  it("allows reads for all three levels and writes for per-action and full", () => {
    for (const level of ["read-only", "per-action", "full"] as const) {
      expect(assertWorkspaceBoundary("/tmp/a.txt", "read", ctx(level))).toBeUndefined();
    }
    for (const level of ["per-action", "full"] as const) {
      expect(assertWorkspaceBoundary("/tmp/a.txt", "write", ctx(level))).toBeUndefined();
    }
  });

  it("does not intersect live read-only for allow_all runs", () => {
    live.level = "read-only";
    expect(assertWorkspaceBoundary("/tmp/a.txt", "write", ctx("full", { permissionMode: "allow_all" }))).toBeUndefined();
  });

  it("enforces strict workspace-auto containment, hard denials, revocation, and zero path fallback", () => {
    const strictCtx = ctx("per-action", {
      conversationId: "strict-conv",
      resolvedWorkspaceRoot: "C:\\workspace",
      strictWorkspacePolicy: strictPolicy(),
    });
    expect(workspaceRestriction("read", strictCtx)).toBe("C:\\workspace");
    expect(workspaceRestriction("write", strictCtx)).toBe("C:\\workspace");

    // Path fallback is unconditionally denied in strict context (including review source pre-snapshot reads).
    expect(() => assertWorkspacePathFallback("C:\\workspace\\a.txt", "read", strictCtx))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_PATH_FALLBACK_DENIED", category: "permission_denied", effectState: "not_applied" }));
    expect(() => assertWorkspacePathFallback("C:\\workspace\\a.txt", "write", strictCtx, "unknown"))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_PATH_FALLBACK_DENIED", effectState: "unknown" }));
    expect(() => readWorkspaceReviewSource("C:\\workspace\\a.txt", strictCtx))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_PATH_FALLBACK_DENIED" }));

    // Live read-only and plan-mode hard denials still take precedence on writes.
    live.level = "read-only";
    expect(() => workspaceRestriction("write", strictCtx))
      .toThrowError(expect.objectContaining({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" }));
    expect(workspaceRestriction("read", strictCtx)).toBe("C:\\workspace");
    live.level = "full";

    enterPlanDiscussing("strict-conv");
    expect(() => workspaceRestriction("write", strictCtx))
      .toThrowError(expect.objectContaining({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" }));
    resetPlanSessionsForTest();

    // Revoked grant, missing root, or mismatched root fail closed.
    const revokedCtx = ctx("full", { strictWorkspacePolicy: strictPolicy({ isGrantActive: () => false }) });
    expect(() => workspaceRestriction("read", revokedCtx))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_GRANT_REVOKED", category: "permission_denied" }));

    const missingRootCtx = ctx("full", { strictWorkspacePolicy: strictPolicy({ rootPath: "" }) });
    expect(() => workspaceRestriction("read", missingRootCtx))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_BOUNDARY", category: "permission_denied" }));

    const mismatchRootCtx = ctx("full", {
      resolvedWorkspaceRoot: "D:\\other",
      strictWorkspacePolicy: strictPolicy({ rootPath: "C:\\workspace" }),
    });
    expect(() => workspaceRestriction("read", mismatchRootCtx))
      .toThrowError(expect.objectContaining({ code: "E_WORKSPACE_BOUNDARY", category: "permission_denied" }));
  });
});
