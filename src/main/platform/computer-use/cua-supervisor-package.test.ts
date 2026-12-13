import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { resolveCuaSupervisorPath } from "./job-supervisor";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const TARGET_WINDOW: TargetWindowIdentity = {
  hwnd: "0x001A0B2C",
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
};

describe("firefly-cua-supervisor packaging & precondition", () => {
  it("includes firefly-cua-supervisor.exe in electron-builder extraResources and package.json scripts", () => {
    const builderYml = parseYaml(readFileSync(path.join(REPO_ROOT, "electron-builder.yml"), "utf8")) as {
      extraResources?: Array<{ from: string; to: string }>;
    };
    const entries = builderYml.extraResources ?? [];
    expect(entries).toContainEqual({
      from: "native/target/release/firefly-cua-supervisor.exe",
      to: "bin/firefly-cua-supervisor.exe",
    });

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build:cua-supervisor"]).toBe("node scripts/build/cua-supervisor.mjs");
    expect(pkg.scripts["verify:cua-supervisor"]).toBe("node scripts/verify/cua-supervisor.mjs");
    expect(pkg.scripts["package:win"]).toContain("build:cua-supervisor");
    expect(pkg.scripts["package:win"]).toContain("verify:cua-supervisor");
    expect(pkg.scripts["package:win:dir"]).toContain("verify:cua-supervisor release/win-unpacked/resources/bin");
    expect(pkg.scripts["verify:installer"]).toContain("verify/cua-supervisor.mjs release/win-unpacked/resources/bin");
  });

  it("keeps input unavailable when the supervisor binary is absent from packaged resources", async () => {
    const emptyResources = mkdtempSync(path.join(os.tmpdir(), "firefly-no-sup-"));
    try {
      const resolved = resolveCuaSupervisorPath({ resourcesDirectory: emptyResources });
      expect(resolved).toBeNull();

      const gate = new ComputerUseLeaseGate({
        enabled: true,
        inputEnabled: true,
        inputPreconditions: () => resolveCuaSupervisorPath({ resourcesDirectory: emptyResources }) !== null,
      });
      gate.recordUserApprovalGrant({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        approvedByUser: true,
        grantOrigin: "user-prompt",
      });
      const acquired = gate.acquireLease({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      });
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;
      gate.bindSnapshot("snap-1", acquired.lease.generation);
      const permit = gate.mintPermit()!;
      const result = await gate.dispatchAction(
        {
          conversationId: "conv-1",
          runId: "run-1",
          source: "work",
          windowsSessionId: 1,
          currentWindow: TARGET_WINDOW,
          snapshotId: "snap-1",
          actionKind: "click",
          permit,
        },
        async () => ({ state: "delivered" as const }),
      );
      expect(result).toEqual({ ok: false, reason: "input-disabled" });
    } finally {
      rmSync(emptyResources, { recursive: true, force: true });
    }
  });

  it("rejects a non-PE placeholder supervisor binary in verifyCuaSupervisor", async () => {
    const modPath = path.join(REPO_ROOT, "scripts", "verify", "cua-supervisor.mjs");
    const { verifyCuaSupervisor } = (await import(modPath)) as {
      verifyCuaSupervisor: (dir?: string) => Promise<{ helperPath: string; size: number }>;
    };
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "firefly-bad-sup-"));
    try {
      writeFileSync(path.join(tempDir, "firefly-cua-supervisor.exe"), "not-a-pe-binary", "utf8");
      await expect(verifyCuaSupervisor(tempDir)).rejects.toThrow(/CUA supervisor|PE|MZ/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
