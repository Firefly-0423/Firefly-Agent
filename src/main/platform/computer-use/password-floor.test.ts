import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  ComputerUseLeaseGate,
  type ApprovalMode,
  type ComputerUseActionKind,
  type TargetWindowIdentity,
} from "./lease-gate";
import {
  createPasswordFloorRecheck,
  evaluatePasswordFloor,
  probeFocusedControlWindows,
  sanitizeObservationForPasswordFloor,
  type PasswordActionVariant,
  type RawObservedControl,
} from "./password-floor";

const TARGET_WINDOW: TargetWindowIdentity = {
  hwnd: "0x001A0B2C",
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
  appId: "notepad",
  executablePath: "C:\\Windows\\System32\\notepad.exe",
};

const PASSWORD_SENTINEL = "S3CR3T_PW_SENTINEL_9912";
const IMAGE_SENTINEL = "BASE64_SENSITIVE_IMAGE_SENTINEL";

describe("password-floor hard floor", () => {
  it("strips values and elementRefs from password and unclassifiable controls without leaking sentinels", () => {
    const raw: RawObservedControl[] = [
      {
        role: "Edit",
        name: "Username",
        value: "alice",
        elementRef: "ref-user",
        isPassword: false,
      },
      {
        role: "Edit",
        name: `Password (${PASSWORD_SENTINEL})`,
        value: PASSWORD_SENTINEL,
        elementRef: "ref-pw",
        isPassword: true,
      },
      {
        role: "Custom",
        name: "SelfDrawnPin",
        value: PASSWORD_SENTINEL,
        elementRef: "ref-custom",
        selfDrawn: true,
      },
      {
        role: "Edit",
        name: "UnknownEdit",
        value: PASSWORD_SENTINEL,
        elementRef: "ref-unknown-edit",
      },
    ];

    const sanitized = sanitizeObservationForPasswordFloor(raw);
    expect(sanitized.redactedCount).toBe(3);
    expect(sanitized.blockedRefs.has("ref-pw")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-custom")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-unknown-edit")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-user")).toBe(false);

    expect(sanitized.nodes).toEqual([
      { role: "Edit", name: "Username", elementRef: "ref-user" },
      { role: "PasswordBox", name: "" },
      { role: "Custom", name: "SelfDrawnPin" },
      { role: "Edit", name: "UnknownEdit" },
    ]);

    const serializedForModelAndLogs = JSON.stringify({
      observation: sanitized.nodes,
      events: [{ type: "observe", nodeCount: sanitized.nodes.length }],
      logs: [{ redactedCount: sanitized.redactedCount }],
    });
    expect(serializedForModelAndLogs).not.toContain(PASSWORD_SENTINEL);
    expect(serializedForModelAndLogs).not.toContain(IMAGE_SENTINEL);
    expect(serializedForModelAndLogs).not.toContain("alice");
    expect(serializedForModelAndLogs).not.toContain("ref-pw");
    expect(serializedForModelAndLogs).not.toContain("ref-custom");
    expect(serializedForModelAndLogs).not.toContain("ref-unknown-edit");
  });

  it.each<PasswordActionVariant>([
    "click",
    "doubleClick",
    "rightClick",
    "typeText",
    "paste",
    "pressKey",
    "scroll",
  ])("refuses %s on password or unclassifiable controls", (actionKind) => {
    const blockedRefs = new Set(["ref-pw"]);
    expect(
      evaluatePasswordFloor({
        actionKind,
        targetElementRef: "ref-pw",
        blockedRefs,
        focusedControl: { isPassword: false },
      }),
    ).toEqual({ blocked: true, reason: "password-control" });

    expect(
      evaluatePasswordFloor({
        actionKind,
        observedControl: { role: "Custom", name: "CanvasInput", selfDrawn: true },
        focusedControl: { isPassword: false },
      }),
    ).toEqual({ blocked: true, reason: "unclassifiable-control" });

    expect(
      evaluatePasswordFloor({
        actionKind,
        observedControl: { role: "Edit", name: "Normal", isPassword: false },
        focusedControl: { isPassword: true },
      }),
    ).toEqual({ blocked: true, reason: "focused-password-control" });

    expect(
      evaluatePasswordFloor({
        actionKind,
        observedControl: { role: "Edit", name: "Normal", isPassword: false },
        focusedControl: { isPassword: "unknown" },
      }),
    ).toEqual({ blocked: true, reason: "focused-password-unknown" });
  });

  it.each<{ mode: ApprovalMode; actionKind: ComputerUseActionKind }>([
    { mode: "per-step", actionKind: "typeText" },
    { mode: "task", actionKind: "click" },
    { mode: "allowlist-auto", actionKind: "pressKey" },
  ])("blocks dispatch ($mode / $actionKind) when normal field turns into password after approval", async ({
    mode,
    actionKind,
  }) => {
    // Even with a gate where inputEnabled is simulated true for floor-verification,
    // recheckBeforeDelivery catches the post-approval password transition with dispatchCount === 0.
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const acquired = gate.acquireLease({
      conversationId: "conv-pw",
      runId: "run-pw",
      source: "work",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    gate.bindSnapshot("snap-1", acquired.lease.generation);
    const permit = gate.mintPermit()!;

    let liveIsPassword: boolean | "unknown" = false;
    const observedControl: RawObservedControl = {
      role: "Edit",
      name: "Search",
      elementRef: "ref-search",
      isPassword: false,
    };

    // At approval time, field is not a password box.
    const preApproval = evaluatePasswordFloor({
      actionKind,
      targetElementRef: "ref-search",
      observedControl,
      focusedControl: { isPassword: liveIsPassword },
    });
    expect(preApproval.blocked).toBe(false);

    // After approval, before delivery, the control becomes a password field.
    liveIsPassword = true;

    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const events: unknown[] = [];
    const logs: unknown[] = [];

    const result = await gate.dispatchAction(
      {
        conversationId: "conv-pw",
        runId: "run-pw",
        source: "work",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind,
        approval: {
          mode,
          approved: true,
          generation: acquired.lease.generation,
          snapshotId: "snap-1",
          actionKind,
          targetWindow: TARGET_WINDOW,
        },
        permit,
        hardFloorBlocked: preApproval.blocked,
        recheckBeforeDelivery: createPasswordFloorRecheck({
          actionKind,
          targetElementRef: "ref-search",
          observedControl,
          getLiveWindow: () => TARGET_WINDOW,
          isRunActive: () => true,
          getLiveFocusedControl: () => ({ isPassword: liveIsPassword }),
        }),
      },
      executor,
    );

    expect(result).toEqual({ ok: false, reason: "hard-floor-blocked" });
    expect(executor).toHaveBeenCalledTimes(0);

    events.push({ type: "dispatch-refused", reason: result.ok ? "" : result.reason });
    logs.push({ actionKind, blocked: true });
    const auditBlob = JSON.stringify({ events, logs });
    expect(auditBlob).not.toContain(PASSWORD_SENTINEL);
    expect(auditBlob).not.toContain(IMAGE_SENTINEL);
  });

  it("keeps input disabled by default in C2b (dispatchCount === 0)", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true });
    const acquired = gate.acquireLease({
      conversationId: "conv-c2b",
      runId: "run-c2b",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    gate.bindSnapshot("snap-1", acquired.lease.generation);
    const permit = gate.mintPermit()!;
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const res = await gate.dispatchAction(
      {
        conversationId: "conv-c2b",
        runId: "run-c2b",
        source: "code",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind: "typeText",
        approval: {
          mode: "per-step",
          approved: true,
          generation: acquired.lease.generation,
          snapshotId: "snap-1",
          actionKind: "typeText",
          targetWindow: TARGET_WINDOW,
        },
        permit,
      },
      executor,
    );
    expect(res).toEqual({ ok: false, reason: "input-disabled" });
    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("probes real Windows UI Automation IsPassword on focused control", async (ctx) => {
    if (process.platform !== "win32") {
      ctx.skip("Windows UI Automation IsPassword probe is only available on win32");
      return;
    }

    // Spawn a real WinForms window with a focused password TextBox, probe UIA IsPassword, then close it.
    const psScript = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$form = New-Object System.Windows.Forms.Form;",
      "$form.Text = 'FireflyPwTest';",
      "$form.Width = 240; $form.Height = 120;",
      "$tb = New-Object System.Windows.Forms.TextBox;",
      "$tb.UseSystemPasswordChar = $true;",
      "$form.Controls.Add($tb);",
      "$form.Add_Shown({ $form.Activate(); $tb.Focus(); Write-Output 'READY' });",
      "[System.Windows.Forms.Application]::Run($form);",
    ].join(" ");

    const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", psScript], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: false,
    });

    try {
      const ready = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 4_000);
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("READY")) {
            clearTimeout(timer);
            resolve(true);
          }
        });
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });

      if (!ready) {
        ctx.skip("Interactive Windows desktop unavailable to focus test form");
        return;
      }

      const state = await probeFocusedControlWindows();
      if (state.isPassword === "unknown") {
        ctx.skip("Focused element unavailable in non-interactive session");
        return;
      }
      // If another window stole focus in the environment, skip rather than flaking.
      if (state.role !== "ControlType.Edit") {
        ctx.skip(`Focus moved to ${state.role ?? "unknown"} during test`);
        return;
      }
      expect(state.isPassword).toBe(true);
    } finally {
      child.kill();
    }
  }, 15_000);
});
