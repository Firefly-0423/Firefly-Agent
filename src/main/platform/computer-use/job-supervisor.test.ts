import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createCuaDriverForTesting } from "./cua-driver";
import { ComputerUseEmergencyStopController } from "./emergency-stop";
import { resolveCuaSupervisorPath } from "./job-supervisor";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";

const TARGET: TargetWindowIdentity = {
  hwnd: "0xABCDEF",
  pid: 2222,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8").trim();
      if (content) return content;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`PID ${pid} is still alive after ${timeoutMs}ms`);
}

describe("Windows Job Object process-tree supervision", () => {
  it("kills a hung child and its grandchild via the Job Object and measures emergency stop timings", async (ctx) => {
    if (process.platform !== "win32") {
      ctx.skip("Windows Job Object process-tree supervision is only supported on win32");
      return;
    }

    const appPath = path.resolve(__dirname, "../../../..");
    const supervisorPath = resolveCuaSupervisorPath({ appPath });
    if (!supervisorPath) {
      ctx.skip("firefly-cua-supervisor.exe not built; run cargo build --bin firefly-cua-supervisor in native/");
      return;
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "firefly-cua-job-"));
    try {
      // 1. Direct supervisor kill test with hung child + grandchild
      const pidsFile = path.join(tempDir, "pids.json");
      const childScript = path.join(tempDir, "hung-tree.mjs");
      writeFileSync(
        childScript,
        `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
        writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));
        setInterval(() => {}, 60000);
        `,
        "utf8",
      );

      const supervisor = spawn(supervisorPath, ["--", process.execPath, childScript], {
        stdio: "ignore",
        windowsHide: true,
      });

      const { childPid, grandchildPid } = JSON.parse(await waitForFile(pidsFile)) as {
        childPid: number;
        grandchildPid: number;
      };
      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      supervisor.kill();
      await new Promise<void>(resolve => supervisor.once("exit", () => resolve()));

      await waitForPidDead(childPid);
      await waitForPidDead(grandchildPid);
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);

      // 2. Full EmergencyStopController + CuaDriver + supervisor integration with timing measurement
      const mcpPidsFile = path.join(tempDir, "mcp-pids.json");
      const mcpServerScript = path.join(tempDir, "fake-cua-mcp.mjs");
      writeFileSync(
        mcpServerScript,
        `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        import readline from "node:readline";

        const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
        writeFileSync(${JSON.stringify(mcpPidsFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));

        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "cua-driver", version: "0.73.1" },
              },
            }) + "\\n");
          } else if (msg.method === "tools/list") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "list_apps", inputSchema: { type: "object", properties: {} } },
                  { name: "list_windows", inputSchema: { type: "object", properties: {} } },
                  { name: "get_window_state", inputSchema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" } } } },
                ],
              },
            }) + "\\n");
          } else if (msg.method === "tools/call" && msg.params?.name === "list_windows") {
            // Hang in-flight so emergency stop must cancel and reap the process tree.
          }
        });
        `,
        "utf8",
      );

      const driver = createCuaDriverForTesting(
        { command: process.execPath, args: [mcpServerScript] },
        { supervisorPath },
      );
      const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
      gate.recordUserApprovalGrant({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        approvedByUser: true,
        grantOrigin: "user-prompt",
      });
      gate.acquireLease({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        windowsSessionId: 1,
        target: TARGET,
      });

      let shortcutCb: (() => void) | undefined;
      const emergencyStop = new ComputerUseEmergencyStopController({
        gate,
        getDriver: () => driver,
        shortcut: {
          register: (_acc, cb) => {
            shortcutCb = cb;
            return true;
          },
          unregister: () => {},
        },
      });
      emergencyStop.registerShortcut("Alt+Shift+X");

      // Start an in-flight call so driver spawns inside Job Object and hangs on list_windows
      const inFlight = driver.listWindows();
      const mcpPids = JSON.parse(await waitForFile(mcpPidsFile)) as {
        childPid: number;
        grandchildPid: number;
      };
      expect(isPidAlive(mcpPids.childPid)).toBe(true);
      expect(isPidAlive(mcpPids.grandchildPid)).toBe(true);

      const stopPromise = new Promise<Awaited<ReturnType<typeof emergencyStop.trigger>>>(resolve => {
        const originalOnStopped = emergencyStop["onStopped"];
        (emergencyStop as unknown as { onStopped?: (r: Awaited<ReturnType<typeof emergencyStop.trigger>>) => void }).onStopped = (r) => {
          originalOnStopped?.(r);
          resolve(r);
        };
      });

      shortcutCb?.();
      const stopResult = await stopPromise;
      const inFlightResult = await inFlight;

      expect(inFlightResult.state).toBe("unknown");
      expect(stopResult.report.processExited).toBe(true);
      expect(stopResult.report.processTreeReaped).toBe(true);
      // Terminating the job immediately on revoke avoids the ~2s MCP stdio EOF wait.
      expect(stopResult.processExitDurationMs).toBeLessThan(1_000);
      await waitForPidDead(mcpPids.childPid);
      await waitForPidDead(mcpPids.grandchildPid);

      console.info(
        `[job-supervisor.test] measured timings: keyPress->revoke=${stopResult.revokeDurationMs.toFixed(3)}ms, revoke->processExit=${stopResult.processExitDurationMs.toFixed(3)}ms`,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
