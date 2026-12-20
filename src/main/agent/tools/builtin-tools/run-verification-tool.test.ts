import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const runner = vi.hoisted(() => ({
  steps: [] as Array<{ executable: string; args: string[]; trust: string; cwd: string; packageRoot?: string; configPath?: string }>,
  hasApprovalCallback: [] as boolean[],
}));
vi.mock("../verification-runner", () => ({
  resolveBuiltinExecutable: (cmd: string) => cmd === "builtin:tsc" ? { executable: "tsc", args: [] } : null,
  VerificationRunner: class {
    async runStep(
      step: { executable: string; args: string[]; trust: string; cwd: string; packageRoot?: string; configPath?: string },
      options?: { onApprovalRequest?: unknown },
    ) {
      runner.steps.push(step);
      runner.hasApprovalCallback.push(typeof options?.onApprovalRequest === "function");
      return { passed: true, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    }
  },
}));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));
import { runVerificationTool } from "./run-verification-tool";

const roots: string[] = [];
afterEach(() => {
  runner.steps = [];
  runner.hasApprovalCallback = [];
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function workspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-verification-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return root;
}
const run = async (verificationType: string, cwd: string) => JSON.parse(await runVerificationTool.execute!({ verificationType, cwd }, {} as never) as string);

describe("run_verification in a Rust workspace", () => {
  it.each([
    ["typecheck", ["check"]],
    ["test", ["test"]],
    ["build", ["build"]],
    ["lint", ["clippy", "--all-targets", "--", "-D", "warnings"]],
  ])("runs cargo for %s as a workspace script", async (kind, args) => {
    const cwd = workspace({ "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n' });
    const result = await run(kind, cwd);
    expect(result).toMatchObject({ passed: true, verificationType: kind });
    expect(runner.steps).toEqual([expect.objectContaining({ executable: "cargo", args, trust: "workspace_script", cwd, type: kind, id: `run_verification_${kind}` })]);
  });
});

it("tells the model to use the project's own command in a workspace it does not recognise", async () => {
  const result = await run("test", workspace({ "pyproject.toml": "[project]\nname = 'demo'\n" }));
  expect(result).toMatchObject({ success: false, passed: false, errorCode: "VERIFICATION_PROJECT_UNSUPPORTED" });
  expect(result.error).toContain("run_shell");
  expect(runner.steps).toEqual([]);
});

it("uses governedVerifiedCwd for project detection and execution when cwd is omitted", async () => {
  const ws = workspace({ "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n' });
  const args = { verificationType: "test" };
  const result = JSON.parse(await runVerificationTool.execute!(args, {
    userQuery: "test",
    resolvedWorkspaceRoot: ws,
    fileAccessLevel: "per-action",
    authorizedToolCall: {
      toolId: "run_verification",
      args,
      approvalRequired: false,
      governedAutoAllow: true,
      governedVerifiedCwd: ws,
    },
  } as never) as string);
  expect(result).toMatchObject({ passed: true, verificationType: "test", actualCwd: fs.realpathSync(ws) });
  expect(runner.steps[0]).toMatchObject({ cwd: fs.realpathSync(ws), packageRoot: fs.realpathSync(ws) });
  expect(runner.hasApprovalCallback).toEqual([true]);
});

it("does not auto-approve when governedVerifiedCwd is missing or outside resolvedWorkspaceRoot", async () => {
  const ws = workspace({ "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n' });
  const outside = workspace({ "Cargo.toml": '[package]\nname = "other"\nversion = "0.1.0"\n' });

  const missingArgs = { verificationType: "test", cwd: ws };
  await runVerificationTool.execute!(missingArgs, {
    userQuery: "test",
    resolvedWorkspaceRoot: ws,
    fileAccessLevel: "per-action",
    authorizedToolCall: {
      toolId: "run_verification",
      args: missingArgs,
      approvalRequired: false,
      governedAutoAllow: true,
    },
  } as never);

  const outsideArgs = { verificationType: "test", cwd: ws };
  await runVerificationTool.execute!(outsideArgs, {
    userQuery: "test",
    resolvedWorkspaceRoot: ws,
    fileAccessLevel: "per-action",
    authorizedToolCall: {
      toolId: "run_verification",
      args: outsideArgs,
      approvalRequired: false,
      governedAutoAllow: true,
      governedVerifiedCwd: outside,
    },
  } as never);

  expect(runner.hasApprovalCallback).toEqual([false, false]);
});

it("resolves tsconfig.json from governedVerifiedCwd when cwd is omitted and only tsconfig.json exists", async () => {
  const ws = workspace({ "tsconfig.json": '{"compilerOptions":{}}\n' });
  const realWs = fs.realpathSync(ws);
  const expectedConfig = path.join(realWs, "tsconfig.json");
  const args = { verificationType: "typecheck" };
  const result = JSON.parse(await runVerificationTool.execute!(args, {
    userQuery: "typecheck",
    resolvedWorkspaceRoot: ws,
    fileAccessLevel: "per-action",
    authorizedToolCall: {
      toolId: "run_verification",
      args,
      approvalRequired: false,
      governedAutoAllow: true,
      governedVerifiedCwd: ws,
    },
  } as never) as string);
  expect(result).toMatchObject({ passed: true, verificationType: "typecheck", actualCwd: realWs });
  expect(runner.steps[0]).toMatchObject({
    cwd: realWs,
    packageRoot: realWs,
    configPath: expectedConfig,
    args: ["-p", expectedConfig, "--noEmit"],
  });
  expect(runner.hasApprovalCallback).toEqual([true]);
});
