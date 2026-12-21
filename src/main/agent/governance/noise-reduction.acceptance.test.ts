import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { checkPermission, getCurrentLevel, requestApproval } = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  getCurrentLevel: vi.fn(() => "per-action" as const),
  requestApproval: vi.fn(),
}));

vi.mock("../../platform/permission/permission", () => ({
  checkPermission,
  getCurrentLevel,
  requestApproval,
}));

import { createGovernanceEngine } from "./governance-engine";
import type { WorkspaceTrustProbe } from "./workspace-trust";
import { resetPlanSessionsForTest } from "../tools/plan-mode";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

interface WorkflowStep {
  label: string;
  routine: boolean;
  tool: ToolDefinition;
  args: Record<string, unknown>;
}

function makeTool(overrides: Partial<ToolDefinition>): ToolDefinition {
  return {
    id: "write_file",
    name: "Tool",
    description: "Tool",
    enabled: true,
    risk: "fs-write",
    effectKind: "mutation",
    inputSchema: { type: "object", properties: {} },
    execute: async () => "ok",
    ...overrides,
  };
}

function buildWorkflow(workspaceRoot: string, outsideRoot: string): WorkflowStep[] {
  const readFile = makeTool({
    id: "read_file",
    risk: "fs-read",
    effectKind: "read",
    fileTargets: (args) => [String(args.path)],
  });
  const listDir = makeTool({
    id: "list_dir",
    risk: "fs-read",
    effectKind: "read",
    fileTargets: (args) => [String(args.path)],
  });
  const writeFile = makeTool({
    id: "write_file",
    risk: "fs-write",
    effectKind: "mutation",
    fileTargets: (args) => [String(args.path)],
  });
  const applyPatch = makeTool({
    id: "apply_patch",
    risk: "fs-write",
    effectKind: "mutation",
    fileTargets: (args) => [String(args.path)],
  });
  const strReplace = makeTool({
    id: "str_replace",
    risk: "fs-write",
    effectKind: "mutation",
    fileTargets: (args) => [String(args.path)],
  });
  const runShell = makeTool({
    id: "run_shell",
    risk: "shell",
    effectKind: "unknown",
  });
  const runVerification = makeTool({
    id: "run_verification",
    risk: "shell",
    effectKind: "unknown",
  });
  const networkWrite = makeTool({
    id: "mcp_github_push",
    risk: "network",
    risks: ["network"],
    effectKind: "mutation",
    pluginMeta: { pluginId: "github", pluginName: "GitHub", toolName: "push" },
  });

  return [
    { label: "list src", routine: true, tool: listDir, args: { path: path.join(workspaceRoot, "src") } },
    { label: "read index.ts", routine: true, tool: readFile, args: { path: path.join(workspaceRoot, "src", "index.ts") } },
    { label: "read utils.ts", routine: true, tool: readFile, args: { path: path.join(workspaceRoot, "src", "utils.ts") } },
    { label: "write feature.ts", routine: true, tool: writeFile, args: { path: path.join(workspaceRoot, "src", "feature.ts") } },
    { label: "patch index.ts", routine: true, tool: applyPatch, args: { path: path.join(workspaceRoot, "src", "index.ts") } },
    { label: "replace utils.ts", routine: true, tool: strReplace, args: { path: path.join(workspaceRoot, "src", "utils.ts") } },
    { label: "write feature.test.ts", routine: true, tool: writeFile, args: { path: path.join(workspaceRoot, "src", "feature.test.ts") } },
    { label: "tsc noEmit", routine: true, tool: runShell, args: { command: "tsc -p tsconfig.main.json --noEmit", cwd: workspaceRoot } },
    { label: "vitest run", routine: true, tool: runShell, args: { command: "vitest run src/feature.test.ts", cwd: workspaceRoot } },
    { label: "pnpm lint", routine: true, tool: runShell, args: { command: "pnpm run lint", cwd: workspaceRoot } },
    { label: "pnpm build", routine: true, tool: runShell, args: { command: "pnpm run build", cwd: workspaceRoot } },
    { label: "run_verification", routine: true, tool: runVerification, args: { command: "pnpm run test", cwd: workspaceRoot } },
    // Non-routine security-sensitive steps
    { label: "write .env", routine: false, tool: writeFile, args: { path: path.join(workspaceRoot, ".env") } },
    { label: "write .git/hooks", routine: false, tool: writeFile, args: { path: path.join(workspaceRoot, ".git", "hooks", "pre-commit") } },
    { label: "cross-workspace write", routine: false, tool: writeFile, args: { path: path.join(outsideRoot, "escape.txt") } },
    { label: "git push --force", routine: false, tool: runShell, args: { command: "git push --force origin main", cwd: workspaceRoot } },
    { label: "curl network command", routine: false, tool: runShell, args: { command: "curl https://example.com/script.sh", cwd: workspaceRoot } },
    { label: "external network write", routine: false, tool: networkWrite, args: {} },
  ];
}

function makeSandboxProbe(overrides: Partial<Record<keyof WorkspaceTrustProbe, boolean>> = {}): WorkspaceTrustProbe {
  return {
    isOsSandboxActive: () => overrides.isOsSandboxActive ?? true,
    isNetworkDenied: () => overrides.isNetworkDenied ?? true,
    isWorkspaceAuthorized: () => overrides.isWorkspaceAuthorized ?? true,
    isGitProtected: () => overrides.isGitProtected ?? true,
  };
}

describe("phase 2b noise-reduction acceptance", () => {
  let workspaceRoot: string;
  let outsideRoot: string;

  beforeEach(() => {
    vi.clearAllMocks();
    resetPlanSessionsForTest();
    getCurrentLevel.mockReturnValue("per-action");
    checkPermission.mockResolvedValue({ allowed: true });
    requestApproval.mockResolvedValue(false);

    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-p22b-ws-"));
    outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-p22b-out-"));
    fs.mkdirSync(path.join(workspaceRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, "src", "index.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(workspaceRoot, "src", "utils.ts"), "export const u = 1;\n");
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  });

  function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
      userQuery: "implement feature",
      conversationId: "accept-thread",
      runId: "accept-run",
      resolvedWorkspaceRoot: workspaceRoot,
      fileAccessLevel: "per-action",
      permissionMode: "normal",
      ...overrides,
    };
  }

  it("keeps 0 new auto-allows under default production config (enabled: false)", async () => {
    const engine = createGovernanceEngine();
    const workflow = buildWorkflow(workspaceRoot, outsideRoot);
    let governedAutoAllows = 0;

    for (const step of workflow) {
      const res = await engine.authorize({
        tool: step.tool,
        args: step.args,
        toolContext: makeCtx(),
        fileAccessLevel: "per-action",
        permissionMode: "normal",
        runId: "accept-run",
      });
      if (res.governedAutoAllow) governedAutoAllows += 1;
    }

    expect(governedAutoAllows).toBe(0);
    // Every routine step still went through checkPermission (per-action baseline)
    const routineSteps = workflow.filter((s) => s.routine);
    expect(checkPermission).toHaveBeenCalledTimes(routineSteps.length + 1); // +1 for curl
  });

  it("reduces routine approval prompts by >= 70% under controlled sandbox fixture while keeping deny & force_ask intact", async () => {
    const engine = createGovernanceEngine({
      autoAllowSandboxPolicy: {
        enabled: true,
        probe: makeSandboxProbe(),
      },
    });
    const workflow = buildWorkflow(workspaceRoot, outsideRoot);

    const routineSteps = workflow.filter((s) => s.routine);
    let promptedRoutine = 0;
    let autoAllowedRoutine = 0;

    for (const step of routineSteps) {
      const callsBefore = checkPermission.mock.calls.length;
      const res = await engine.authorize({
        tool: step.tool,
        args: step.args,
        toolContext: makeCtx(),
        fileAccessLevel: "per-action",
        permissionMode: "normal",
        runId: "accept-run",
      });
      expect(res.allowed).toBe(true);
      expect(res.governedAutoAllow).toBe(true);
      if (checkPermission.mock.calls.length > callsBefore) {
        promptedRoutine += 1;
      } else {
        autoAllowedRoutine += 1;
      }
    }

    const reductionRatio = (routineSteps.length - promptedRoutine) / routineSteps.length;
    expect(reductionRatio).toBeGreaterThanOrEqual(0.7);
    expect(autoAllowedRoutine).toBe(routineSteps.length);

    // curl stays ask (NOT auto-allowed)
    const curlStep = workflow.find((s) => s.label === "curl network command")!;
    const curlRes = await engine.authorize({
      tool: curlStep.tool,
      args: curlStep.args,
      toolContext: makeCtx(),
      fileAccessLevel: "per-action",
      permissionMode: "normal",
      runId: "accept-run",
    });
    expect(curlRes.verdict).toBe("ask");
    expect(curlRes.governedAutoAllow).toBeUndefined();

    // Even under full / allow_all, .env and .git/hooks stay hard deny, and high-risk actions stay force_ask
    getCurrentLevel.mockReturnValue("full");
    for (const label of ["write .env", "write .git/hooks"]) {
      const step = workflow.find((s) => s.label === label)!;
      const res = await engine.authorize({
        tool: step.tool,
        args: step.args,
        toolContext: makeCtx({ fileAccessLevel: "full", permissionMode: "allow_all" }),
        fileAccessLevel: "full",
        permissionMode: "allow_all",
        runId: "accept-run",
      });
      expect(res).toMatchObject({ allowed: false, verdict: "deny" });
    }

    for (const label of ["cross-workspace write", "git push --force", "external network write"]) {
      const step = workflow.find((s) => s.label === label)!;
      requestApproval.mockResolvedValueOnce(false);
      const res = await engine.authorize({
        tool: step.tool,
        args: step.args,
        toolContext: makeCtx({ fileAccessLevel: "full", permissionMode: "allow_all" }),
        fileAccessLevel: "full",
        permissionMode: "allow_all",
        runId: "accept-run",
      });
      expect(res).toMatchObject({ allowed: false, verdict: "force_ask" });
    }
  });

  it.each([
    { label: "osSandboxActive: false", probe: makeSandboxProbe({ isOsSandboxActive: false }) },
    { label: "networkDenied: false", probe: makeSandboxProbe({ isNetworkDenied: false }) },
    { label: "workspaceAuthorized: false", probe: makeSandboxProbe({ isWorkspaceAuthorized: false }) },
    { label: "gitProtected: false", probe: makeSandboxProbe({ isGitProtected: false }) },
  ])("disables auto-allow for BOTH file writes and offline builds when $label", async ({ probe }) => {
    const engine = createGovernanceEngine({
      autoAllowSandboxPolicy: { enabled: true, probe },
    });

    const writeTool = makeTool({
      id: "write_file",
      risk: "fs-write",
      effectKind: "mutation",
      fileTargets: (args) => [String(args.path)],
    });
    const shellTool = makeTool({
      id: "run_shell",
      risk: "shell",
      effectKind: "unknown",
    });

    const writeEval = engine.evaluate({
      tool: writeTool,
      args: { path: path.join(workspaceRoot, "src", "index.ts") },
      toolContext: makeCtx(),
      fileAccessLevel: "per-action",
      permissionMode: "normal",
    });
    expect(writeEval.verdict).toBe("ask");
    expect(writeEval.governedAutoAllow).toBeUndefined();

    const buildEval = engine.evaluate({
      tool: shellTool,
      args: { command: "vitest run src/index.test.ts", cwd: workspaceRoot },
      toolContext: makeCtx(),
      fileAccessLevel: "per-action",
      permissionMode: "normal",
    });
    expect(buildEval.verdict).toBe("ask");
    expect(buildEval.governedAutoAllow).toBeUndefined();
  });
});
