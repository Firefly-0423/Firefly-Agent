import fs from "node:fs";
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
import { canAutoAllowOfflineBuild, isOfflineRoutineBuildCommand } from "./offline-build-policy";
import { assessWorkspaceTrust, isTargetStrictlyInsideWorkspace, type WorkspaceTrustProbe } from "./workspace-trust";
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

describe("workspace-trust", () => {
  it("defaults osSandboxActive and networkDenied to false in production (git alone never satisfies)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-trust-"));
    try {
      fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
      const trust = assessWorkspaceTrust(tmp);
      expect(trust.gitProtected).toBe(true);
      expect(trust.workspaceAuthorized).toBe(false);
      expect(trust.osSandboxActive).toBe(false);
      expect(trust.networkDenied).toBe(false);
      expect(trust.allSatisfied).toBe(false);
      expect(trust.missingPreconditions).toEqual(["os_sandbox_inactive", "network_not_denied", "workspace_unauthorized"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses auto-allow when explicit workspace authorization is missing even if sandbox and git are active", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-trust-noauth-"));
    try {
      fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
      const probe: WorkspaceTrustProbe = {
        isOsSandboxActive: () => true,
        isNetworkDenied: () => true,
      };
      const trust = assessWorkspaceTrust(tmp, { probe });
      expect(trust.workspaceAuthorized).toBe(false);
      expect(trust.allSatisfied).toBe(false);
      expect(trust.missingPreconditions).toEqual(["workspace_unauthorized"]);

      const engine = createGovernanceEngine({
        getCurrentLevel: () => "per-action",
        autoAllowSandboxPolicy: { enabled: true, probe },
      });
      const evaluation = engine.evaluate({
        tool: { id: "run_verification", name: "run_verification", description: "verify", risk: "shell", effectKind: "verification" },
        args: { verificationType: "test" },
        toolContext: { userQuery: "test", resolvedWorkspaceRoot: tmp },
      });
      expect(evaluation.verdict).toBe("ask");
      expect(evaluation.governedAutoAllow).toBeUndefined();
      expect(evaluation.governedVerifiedCwd).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits governedVerifiedCwd for run_verification when cwd is omitted or relative", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-trust-cwd-"));
    try {
      fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "subpkg"), { recursive: true });
      const engine = createGovernanceEngine({
        getCurrentLevel: () => "per-action",
        autoAllowSandboxPolicy: {
          enabled: true,
          probe: {
            isOsSandboxActive: () => true,
            isNetworkDenied: () => true,
            isWorkspaceAuthorized: () => true,
          },
        },
      });
      const omitted = engine.evaluate({
        tool: { id: "run_verification", name: "run_verification", description: "verify", risk: "shell", effectKind: "verification" },
        args: { verificationType: "test" },
        toolContext: { userQuery: "test", resolvedWorkspaceRoot: tmp },
      });
      expect(omitted.verdict).toBe("allow");
      expect(omitted.governedAutoAllow).toBe(true);
      expect(omitted.governedVerifiedCwd).toBe(fs.realpathSync.native(tmp));

      const relative = engine.evaluate({
        tool: { id: "run_verification", name: "run_verification", description: "verify", risk: "shell", effectKind: "verification" },
        args: { verificationType: "test", cwd: "subpkg" },
        toolContext: { userQuery: "test", resolvedWorkspaceRoot: tmp },
      });
      expect(relative.verdict).toBe("allow");
      expect(relative.governedAutoAllow).toBe(true);
      expect(relative.governedVerifiedCwd).toBe(fs.realpathSync.native(path.join(tmp, "subpkg")));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("recognizes valid .git worktree pointer file and rejects missing/empty .git", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-trust-wt-"));
    try {
      const probe: WorkspaceTrustProbe = {
        isOsSandboxActive: () => true,
        isNetworkDenied: () => true,
        isWorkspaceAuthorized: () => true,
      };
      expect(assessWorkspaceTrust(tmp, { probe }).gitProtected).toBe(false);

      fs.writeFileSync(path.join(tmp, ".git"), "gitdir: /some/repo/.git/worktrees/wt\n");
      const satisfied = assessWorkspaceTrust(tmp, { probe });
      expect(satisfied.gitProtected).toBe(true);
      expect(satisfied.allSatisfied).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces strict containment (rejects .., .git, .env, and symlink escapes)", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-contain-ws-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-contain-out-"));
    try {
      fs.mkdirSync(path.join(ws, "src"), { recursive: true });
      fs.mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
      fs.writeFileSync(path.join(ws, "src", "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(out, "secret.txt"), "secret\n");

      expect(isTargetStrictlyInsideWorkspace(path.join(ws, "src", "a.ts"), ws)).toBe(true);
      expect(isTargetStrictlyInsideWorkspace(path.join(ws, "src", "new.ts"), ws)).toBe(true);
      expect(isTargetStrictlyInsideWorkspace(path.join(ws, "..", "escape.ts"), ws)).toBe(false);
      expect(isTargetStrictlyInsideWorkspace(path.join(ws, ".env"), ws)).toBe(false);
      expect(isTargetStrictlyInsideWorkspace(path.join(ws, ".git", "hooks", "pre-commit"), ws)).toBe(false);
      expect(isTargetStrictlyInsideWorkspace(path.join(ws, ".git", "config"), ws)).toBe(false);

      const linkPath = path.join(ws, "src", "link-out.txt");
      let linked = false;
      try {
        fs.symlinkSync(path.join(out, "secret.txt"), linkPath);
        linked = true;
      } catch {
        // Skip symlink assertion if OS policy disallows unprivileged symlinks
      }
      if (linked) {
        expect(isTargetStrictlyInsideWorkspace(linkPath, ws)).toBe(false);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("offline-build-policy", () => {
  it.each([
    "tsc --noEmit",
    "tsc -p tsconfig.main.json --noEmit",
    "vitest run src/main/agent/governance/governance-engine.test.ts",
    "jest src/app.test.ts",
    "pytest tests/",
    "cargo check --offline",
    "cargo test --offline",
    "cargo build --offline",
    "cargo clippy --offline",
    "npm run build",
    "pnpm run test",
    "yarn run lint",
    "pnpm run typecheck",
    "node --test test/basic.test.mjs",
    "go test ./...",
  ])("recognizes offline routine build/test command: %s", (cmd) => {
    expect(isOfflineRoutineBuildCommand(cmd)).toBe(true);
  });

  it.each([
    "cargo test",
    "cargo build",
    "npm install lodash",
    "pnpm add zod",
    "yarn add react",
    "npm publish",
    "curl https://example.com",
    "wget https://example.com/a",
    "npx vitest run",
    "git push origin main",
    "git pull",
    "git fetch",
    "git clone https://example.com/repo.git",
    "vitest run && rm -rf dist",
    "tsc --noEmit || echo fail",
    "pnpm run test; ls",
    "pnpm run lint | head",
    "tsc --noEmit > out.log",
    "pytest < input.txt",
    "node -e 'process.exit(0)'",
    "rm -rf /tmp/x",
  ])("rejects non-offline, chained, network, or high-risk command: %s", (cmd) => {
    expect(isOfflineRoutineBuildCommand(cmd)).toBe(false);
  });

  it("canAutoAllowOfflineBuild requires trust.allSatisfied and cwd inside workspace", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-build-ws-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-build-out-"));
    try {
      fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
      const trustOk = assessWorkspaceTrust(ws, {
        probe: {
          isOsSandboxActive: () => true,
          isNetworkDenied: () => true,
          isWorkspaceAuthorized: () => true,
        },
      });
      const trustBad = assessWorkspaceTrust(ws, {
        probe: {
          isOsSandboxActive: () => false,
          isNetworkDenied: () => true,
          isWorkspaceAuthorized: () => true,
        },
      });
      expect(canAutoAllowOfflineBuild({ command: "vitest run", trust: trustOk, cwd: ws })).toBe(true);
      expect(canAutoAllowOfflineBuild({ command: "vitest run", trust: trustBad, cwd: ws })).toBe(false);
      expect(canAutoAllowOfflineBuild({ command: "vitest run", trust: trustOk, cwd: out })).toBe(false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("5-state soft_reject and governedAutoAllow revalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentLevel.mockReturnValue("per-action");
    checkPermission.mockResolvedValue({ allowed: true });
    requestApproval.mockResolvedValue(false);
    resetPlanSessionsForTest();
  });

  it("never lets softRejectEvaluator relax deny or force_ask", async () => {
    getCurrentLevel.mockReturnValue("full");
    const engine = createGovernanceEngine({
      softRejectEvaluator: () => ({ rejectContent: "please tweak", reason: "lint" }),
    });
    const writeTool = makeTool({
      id: "write_file",
      risk: "fs-write",
      fileTargets: (args) => [String(args.path)],
    });
    const shellTool = makeTool({ id: "run_shell", risk: "shell", effectKind: "unknown" });

    // deny stays deny
    const denyRes = await engine.authorize({
      tool: writeTool,
      args: { path: path.join(os.tmpdir(), ".env") },
      fileAccessLevel: "full",
      permissionMode: "allow_all",
      runId: "gov-run",
    });
    expect(denyRes).toMatchObject({ allowed: false, verdict: "deny" });

    // force_ask stays force_ask
    const forceRes = await engine.authorize({
      tool: shellTool,
      args: { command: "git push --force origin main" },
      fileAccessLevel: "full",
      permissionMode: "allow_all",
      runId: "gov-run",
    });
    expect(forceRes).toMatchObject({ allowed: false, verdict: "force_ask" });
  });

  it("enforces consecutive soft-reject fuse (3rd escalates to ask) and resets on allow", async () => {
    let shouldReject = true;
    const engine = createGovernanceEngine({
      softRejectEvaluator: () => (shouldReject ? { rejectContent: "bad path arg", reason: "invalid_arg" } : undefined),
    });
    const writeTool = makeTool({ id: "write_file", risk: "fs-write" });
    const baseInput = {
      tool: writeTool,
      args: { path: "src/a.ts" },
      fileAccessLevel: "per-action" as const,
      permissionMode: "normal" as const,
      runId: "gov-run",
    };

    const r1 = await engine.authorize(baseInput);
    expect(r1).toMatchObject({ allowed: false, verdict: "soft_reject", rejectContent: "bad path arg" });

    const r2 = await engine.authorize(baseInput);
    expect(r2).toMatchObject({ allowed: false, verdict: "soft_reject", rejectContent: "bad path arg" });

    // 3rd consecutive soft reject escalates to ask (invokes checkPermission)
    checkPermission.mockResolvedValueOnce({ allowed: true });
    const r3 = await engine.authorize(baseInput);
    expect(r3).toMatchObject({ allowed: true, verdict: "ask" });
    expect(checkPermission).toHaveBeenCalledTimes(1);

    // Streak reset after approval -> next soft reject starts fresh at 1
    shouldReject = true;
    const r4 = await engine.authorize(baseInput);
    expect(r4).toMatchObject({ allowed: false, verdict: "soft_reject" });
  });

  it("revalidate honors governedAutoAllow only when enabled + trust satisfied, and never relaxes deny/force_ask", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-reval-ws-"));
    try {
      fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
      const writeTool = makeTool({
        id: "write_file",
        risk: "fs-write",
        fileTargets: (args) => [String(args.path)],
      });
      const shellTool = makeTool({ id: "run_shell", risk: "shell", effectKind: "unknown" });
      const probe: WorkspaceTrustProbe = {
        isOsSandboxActive: () => true,
        isNetworkDenied: () => true,
        isWorkspaceAuthorized: () => true,
      };
      const ctx = makeContext({ resolvedWorkspaceRoot: ws, fileAccessLevel: "per-action" });

      const disabledEngine = createGovernanceEngine();
      expect(disabledEngine.revalidate({
        tool: writeTool,
        args: { path: path.join(ws, "a.ts") },
        toolContext: ctx,
        fileAccessLevel: "per-action",
        approvalRequired: false,
        governedAutoAllow: true,
      })).toBe(false);

      const enabledEngine = createGovernanceEngine({ autoAllowSandboxPolicy: { enabled: true, probe } });
      expect(enabledEngine.revalidate({
        tool: writeTool,
        args: { path: path.join(ws, "a.ts") },
        toolContext: ctx,
        fileAccessLevel: "per-action",
        approvalRequired: false,
        governedAutoAllow: true,
      })).toBe(true);

      // deny is NEVER relaxed
      expect(enabledEngine.revalidate({
        tool: writeTool,
        args: { path: path.join(ws, ".env") },
        toolContext: ctx,
        fileAccessLevel: "per-action",
        approvalRequired: false,
        governedAutoAllow: true,
      })).toBe(false);

      // force_ask is NEVER relaxed
      expect(enabledEngine.revalidate({
        tool: shellTool,
        args: { command: "git push --force origin main" },
        toolContext: ctx,
        fileAccessLevel: "per-action",
        approvalRequired: false,
        governedAutoAllow: true,
      })).toBe(false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

it("checks without spending and consumes only the exact force-ask run/call/owner/arguments, without lending approval to cloned external args", async () => {
  getCurrentLevel.mockReturnValue("per-action" as never);
  const engine=createGovernanceEngine();
  const tool=makeTool({id:"plugin_fixture__draft",risk:"network",effectKind:"external_side_effect"});
  const args={subject:"synthetic draft",to:["reader@example.invalid"]};
  const binding={tool,args,fileAccessLevel:"per-action" as const,permissionMode:"normal" as const,runId:"bound-run",ownerGeneration:"owner-1"};
  requestApproval.mockResolvedValueOnce(true);
  expect(await engine.authorize({...binding,origin:{toolCallId:"bound-call"}})).toMatchObject({allowed:true,verdict:"force_ask",receiptIssued:true});
  const revalidate={...binding,approvalRequired:true,toolCallId:"bound-call",phase:"check" as const};
  expect(engine.revalidate({...revalidate,runId:"other-run"})).toBe(false);
  expect(engine.revalidate({...revalidate,toolCallId:"other-call"})).toBe(false);
  expect(engine.revalidate({...revalidate,toolCallId:undefined})).toBe(false);
  expect(engine.revalidate({...revalidate,ownerGeneration:"different-owner"})).toBe(false);
  expect(engine.revalidate({...revalidate,ownerGeneration:undefined})).toBe(false);
  expect(engine.revalidate({...revalidate,args:{...args,subject:"changed"}})).toBe(false);
  expect(engine.revalidate(revalidate)).toBe(true);
  expect(engine.revalidate({...revalidate,args:structuredClone(args)})).toBe(false);
  expect(engine.revalidate({...revalidate,phase:"consume"})).toBe(true);
  expect(engine.revalidate(revalidate)).toBe(false);
  expect(engine.revalidate({...revalidate,phase:"consume"})).toBe(false);
});
