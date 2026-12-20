import path from "node:path";
import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { checkPermission, getCurrentLevel, requestApproval } = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  getCurrentLevel: vi.fn(() => "read-only" as const),
  requestApproval: vi.fn(),
}));

vi.mock("../../platform/permission/permission", () => ({
  checkPermission,
  getCurrentLevel,
  requestApproval,
}));

import { createGovernanceEngine, evaluateGovernancePolicy } from "./governance-engine";
import { assessHighRiskAction, isHighRiskShellCommand, isPathOutsideWorkspace } from "./high-risk-policy";
import { enterPlanDiscussing, resetPlanSessionsForTest } from "../tools/plan-mode";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ToolContext } from "../../tooling/registry/tool-context";

function makeTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    id: "write_file",
    name: "Write File",
    description: "Write a file",
    enabled: true,
    risk: "fs-write",
    effectKind: "mutation",
    inputSchema: { type: "object", properties: {} },
    execute: async () => "ok",
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    userQuery: "test",
    conversationId: "gov-thread",
    runId: "gov-run",
    ...overrides,
  };
}

describe("high-risk-policy", () => {
  it.each([
    "git push --force origin main",
    "git push -f",
    "git reset --hard HEAD~1",
    "git clean -fd",
    "git clean -fx",
    "git clean -f",
    "rm -rf /tmp/build",
    "echo ok && rm -rf ./dist",
    "del /s /q C:\\temp\\old",
    "rmdir /s /q C:\\temp\\old",
    "Remove-Item C:\\temp\\old -Recurse -Force",
  ])("flags irreversible high-risk shell command as force_ask: %s", (command) => {
    expect(isHighRiskShellCommand(command).highRisk).toBe(true);
  });

  it.each([
    "git status",
    "git diff HEAD",
    "git push origin main",
    "git reset --soft HEAD~1",
    "git clean -n",
    "rm temp.txt",
    'echo "git reset --hard && rm -rf /"',
    "pnpm test",
  ])("keeps benign shell command non-force_ask: %s", (command) => {
    expect(isHighRiskShellCommand(command).highRisk).toBe(false);
  });

  it("detects cross-workspace destructive writes and allows in-workspace writes", () => {
    const workspaceRoot = path.join(os.tmpdir(), "firefly-gov-ws");
    const inside = path.join(workspaceRoot, "src", "index.ts");
    const outsideAbs = path.join(os.tmpdir(), "firefly-gov-outside", "secret.txt");
    const outsideRel = path.join("..", "outside.txt");

    expect(isPathOutsideWorkspace(inside, workspaceRoot)).toBe(false);
    expect(isPathOutsideWorkspace(outsideAbs, workspaceRoot)).toBe(true);
    expect(isPathOutsideWorkspace(outsideRel, workspaceRoot)).toBe(true);

    const writeTool = makeTool({
      id: "write_file",
      risk: "fs-write",
      effectKind: "mutation",
      fileTargets: (args) => [String(args.path)],
    });
    const ctx = makeContext({ resolvedWorkspaceRoot: workspaceRoot });

    expect(assessHighRiskAction({ tool: writeTool, args: { path: inside }, toolContext: ctx }).isHighRisk).toBe(false);
    expect(assessHighRiskAction({ tool: writeTool, args: { path: outsideAbs }, toolContext: ctx })).toMatchObject({
      isHighRisk: true,
      reason: "cross_workspace_write",
    });
  });

  it("flags MCP / external network mutation tools and computer_use as force_ask", () => {
    const mcpNetMutation = makeTool({
      id: "mcp_github_push",
      risk: "network",
      effectKind: "mutation",
      pluginMeta: { pluginId: "github", pluginName: "GitHub", toolName: "push" },
    });
    expect(assessHighRiskAction({ tool: mcpNetMutation, args: {} })).toMatchObject({
      isHighRisk: true,
      reason: "external_network_write",
    });

    const benignNetRead = makeTool({
      id: "mcp_github_get",
      risk: "network",
      effectKind: "read",
      pluginMeta: { pluginId: "github", pluginName: "GitHub", toolName: "get" },
    });
    expect(assessHighRiskAction({ tool: benignNetRead, args: {} }).isHighRisk).toBe(false);

    const computerUse = makeTool({ id: "computer_use", risk: "input-control", effectKind: "external_side_effect" });
    expect(assessHighRiskAction({ tool: computerUse, args: {} })).toMatchObject({
      isHighRisk: true,
      reason: "input_control",
    });
  });
});

describe("L7 governance-engine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentLevel.mockReturnValue("read-only");
    checkPermission.mockResolvedValue({ allowed: true });
    requestApproval.mockResolvedValue(false);
    resetPlanSessionsForTest();
  });

  it("keeps protected-file-targets (.env, .git/hooks, vault) hard deny and never calls requestApproval", async () => {
    getCurrentLevel.mockReturnValue("full");
    const engine = createGovernanceEngine();
    const writeTool = makeTool({
      id: "write_file",
      risk: "fs-write",
      fileTargets: (args) => [String(args.path)],
    });

    for (const target of [
      path.join(os.tmpdir(), ".env"),
      path.join(os.tmpdir(), "repo", ".git", "hooks", "pre-commit"),
      path.join(os.tmpdir(), "host-credential-vault.json"),
    ]) {
      const args = { path: target };
      const res = await engine.authorize({
        tool: writeTool,
        args,
        toolContext: makeContext({ permissionMode: "allow_all", fileAccessLevel: "full" }),
        permissionMode: "allow_all",
        fileAccessLevel: "full",
        runId: "gov-run",
      });
      expect(res).toMatchObject({ allowed: false, verdict: "deny" });
      expect(engine.revalidate({
        tool: writeTool,
        args,
        toolContext: makeContext({ permissionMode: "allow_all", fileAccessLevel: "full" }),
        permissionMode: "allow_all",
        fileAccessLevel: "full",
        approvalRequired: true,
      })).toBe(false);
    }
    expect(requestApproval).not.toHaveBeenCalled();
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("keeps read-only write, isPlanReadOnly, and isCatastrophicCommand hard deny", async () => {
    const engine = createGovernanceEngine();
    const writeTool = makeTool({ id: "write_file", risk: "fs-write" });

    // read-only write
    getCurrentLevel.mockReturnValue("read-only");
    const roRes = await engine.authorize({
      tool: writeTool,
      args: { path: "a.txt" },
      fileAccessLevel: "read-only",
      permissionMode: "normal",
      runId: "gov-run",
    });
    expect(roRes).toMatchObject({ allowed: false, verdict: "deny" });

    // isPlanReadOnly even under full / allow_all
    getCurrentLevel.mockReturnValue("full");
    enterPlanDiscussing("gov-thread");
    const planRes = await engine.authorize({
      tool: writeTool,
      args: { path: "a.txt" },
      conversationId: "gov-thread",
      fileAccessLevel: "full",
      permissionMode: "allow_all",
      runId: "gov-run",
    });
    expect(planRes).toMatchObject({ allowed: false, verdict: "deny" });
    resetPlanSessionsForTest();

    // isCatastrophicCommand even under full / allow_all
    const shellTool = makeTool({ id: "run_shell", risk: "shell", effectKind: "unknown" });
    const catRes = await engine.authorize({
      tool: shellTool,
      args: { command: "mkfs.ext4 /dev/sda1" },
      fileAccessLevel: "full",
      permissionMode: "allow_all",
      runId: "gov-run",
    });
    expect(catRes).toMatchObject({ allowed: false, verdict: "deny" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it.each([
    { label: "full level", fileAccessLevel: "full" as const, permissionMode: "normal" as const },
    { label: "allow_all mode", fileAccessLevel: "full" as const, permissionMode: "allow_all" as const },
  ])("force_ask under $label calls requestApproval directly and blocks when denied or non-interactive", async ({ fileAccessLevel, permissionMode }) => {
    getCurrentLevel.mockReturnValue("full");
    const engine = createGovernanceEngine();
    const shellTool = makeTool({ id: "run_shell", risk: "shell", effectKind: "unknown" });
    const args = { command: "git reset --hard HEAD~1" };

    // Non-interactive cases: approvals === "refuse", missing runId, channelToolsOnly
    expect(await engine.authorize({
      tool: shellTool, args, fileAccessLevel, permissionMode, runId: "gov-run", approvals: "refuse",
    })).toMatchObject({ allowed: false, verdict: "force_ask" });
    expect(await engine.authorize({
      tool: shellTool, args, fileAccessLevel, permissionMode, runId: undefined,
    })).toMatchObject({ allowed: false, verdict: "force_ask" });
    expect(await engine.authorize({
      tool: shellTool, args, fileAccessLevel, permissionMode, runId: "gov-run", channelToolsOnly: true,
    })).toMatchObject({ allowed: false, verdict: "force_ask" });
    expect(requestApproval).not.toHaveBeenCalled();

    // User denies
    requestApproval.mockResolvedValueOnce(false);
    const denied = await engine.authorize({
      tool: shellTool,
      args,
      fileAccessLevel,
      permissionMode,
      runId: "gov-run",
      origin: { toolCallId: "tc-deny" },
    });
    expect(denied).toMatchObject({ allowed: false, verdict: "force_ask" });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(checkPermission).not.toHaveBeenCalled();
    expect(engine.revalidate({
      tool: shellTool, args, fileAccessLevel, permissionMode, approvalRequired: true, runId: "gov-run", toolCallId: "tc-deny",
    })).toBe(false);
  });

  it("force_ask under full / allow_all issues a one-shot receipt on approval and rejects without receipt or on replay", async () => {
    getCurrentLevel.mockReturnValue("full");
    const engine = createGovernanceEngine();
    const shellTool = makeTool({ id: "run_shell", risk: "shell", effectKind: "unknown" });
    const args = { command: "git push --force origin main" };

    // Without prior approval, revalidate fails even with approvalRequired=true and allow_all
    expect(engine.revalidate({
      tool: shellTool, args, fileAccessLevel: "full", permissionMode: "allow_all", approvalRequired: true, runId: "gov-run", toolCallId: "tc-1",
    })).toBe(false);

    // Approve once
    requestApproval.mockResolvedValueOnce(true);
    const approved = await engine.authorize({
      tool: shellTool,
      args,
      fileAccessLevel: "full",
      permissionMode: "allow_all",
      runId: "gov-run",
      origin: { toolCallId: "tc-1" },
    });
    expect(approved).toEqual({ allowed: true, verdict: "force_ask", receiptIssued: true });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(checkPermission).not.toHaveBeenCalled();

    // First revalidation succeeds and consumes the one-shot receipt
    expect(engine.revalidate({
      tool: shellTool, args, fileAccessLevel: "full", permissionMode: "allow_all", approvalRequired: true, runId: "gov-run", toolCallId: "tc-1",
    })).toBe(true);

    // Second revalidation (replay) fails
    expect(engine.revalidate({
      tool: shellTool, args, fileAccessLevel: "full", permissionMode: "allow_all", approvalRequired: true, runId: "gov-run", toolCallId: "tc-1",
    })).toBe(false);
  });

  it("enforces verdict priority deny > force_ask > ask > allow", () => {
    const workspaceRoot = path.join(os.tmpdir(), "firefly-priority-ws");
    const writeTool = makeTool({
      id: "write_file",
      risk: "fs-write",
      fileTargets: (args) => [String(args.path)],
    });

    // Protected path outside workspace -> deny (not force_ask)
    getCurrentLevel.mockReturnValue("full");
    expect(evaluateGovernancePolicy({
      tool: writeTool,
      args: { path: path.join(os.tmpdir(), ".env") },
      toolContext: makeContext({ resolvedWorkspaceRoot: workspaceRoot, fileAccessLevel: "full", permissionMode: "allow_all" }),
    }).verdict).toBe("deny");
  });
});
