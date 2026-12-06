import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  ComputerUseLeaseGate,
  type ApprovalMode,
  type ComputerUseActionKind,
  type TargetWindowIdentity,
} from "./lease-gate";
import {
  createSensitiveFlowRecheck,
  evaluateSensitiveFlowFloor,
  sanitizeObservationForSensitiveFlow,
  verifyAllowListedV1App,
  type RawFlowControl,
  type SensitiveFlowSurfaceState,
} from "./sensitive-flow-floor";

const NOTEPAD_WINDOW: TargetWindowIdentity = {
  hwnd: "0x001A0B2C",
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
  appId: "notepad",
  executablePath: "C:\\Windows\\System32\\notepad.exe",
};

const VERIFIED_NOTEPAD: SensitiveFlowSurfaceState = {
  app: {
    appId: "notepad",
    executablePath: "C:\\Windows\\System32\\notepad.exe",
    identityVerified: true,
  },
  surfaceFlow: "standard",
  classificationReliable: true,
};

const CAPTCHA_SENTINEL = "CAPTCHA_CODE_7X9Q";
const OTP_SENTINEL = "OTP_849201";
const PAYMENT_SENTINEL = "CARD_4111_XXXX_1111_PAY";
const IMAGE_SENTINEL = "PNG_CAPTCHA_FRAME_BYTES";

describe("captcha and payment hard floor", () => {
  it("verifies only v1 allow-listed apps (Notepad, Calculator, Explorer) and never trusts unverified identity", () => {
    expect(
      verifyAllowListedV1App({
        appId: "notepad",
        executablePath: "C:\\Windows\\System32\\notepad.exe",
        identityVerified: true,
      }),
    ).toEqual({ ok: true, appId: "notepad" });

    expect(
      verifyAllowListedV1App({
        appId: "calculator",
        packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
        identityVerified: true,
      }),
    ).toEqual({ ok: true, appId: "calculator" });

    expect(
      verifyAllowListedV1App({
        appId: "explorer",
        executablePath: "C:\\Windows\\explorer.exe",
        identityVerified: true,
      }),
    ).toEqual({ ok: true, appId: "explorer" });

    // Even if appId says notepad, mismatched executable or unverified identity is rejected.
    expect(
      verifyAllowListedV1App({
        appId: "notepad",
        executablePath: "C:\\Temp\\evil-checkout.exe",
        identityVerified: true,
      }),
    ).toEqual({ ok: false, reason: "app-identity-unverified" });

    // The right file name outside the Windows directory is a look-alike, not the system app.
    for (const [appId, lookAlike] of [
      ["notepad", "C:\\Users\\me\\Downloads\\notepad.exe"],
      ["notepad", "D:\\Windows\\System32\\notepad.exe"],
      ["explorer", "C:\\Windows\\Temp\\explorer.exe"],
    ] as const) {
      expect(verifyAllowListedV1App({ appId, executablePath: lookAlike, identityVerified: true }), lookAlike)
        .toEqual({ ok: false, reason: "app-identity-unverified" });
    }

    expect(
      verifyAllowListedV1App({
        appId: "notepad",
        executablePath: "C:\\Windows\\System32\\notepad.exe",
        identityVerified: false,
      }),
    ).toEqual({ ok: false, reason: "app-identity-unverified" });

    // Non-allowlisted apps (e.g., browser or payment app) are blocked and handed to user.
    expect(
      verifyAllowListedV1App({
        appId: "chrome",
        executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        identityVerified: true,
      }),
    ).toEqual({ ok: false, reason: "app-not-allowlisted" });
  });

  it("blocks captcha image, OTP input, popup dialog, and unknown self-drawn regions with zero leaks", () => {
    const controls: RawFlowControl[] = [
      {
        role: "Image",
        name: `Captcha (${CAPTCHA_SENTINEL})`,
        elementRef: "ref-captcha-img",
        imagePayload: IMAGE_SENTINEL,
        controlFlow: "captcha",
        classificationReliable: true,
      },
      {
        role: "Edit",
        name: "OTP",
        value: OTP_SENTINEL,
        elementRef: "ref-otp",
        controlFlow: "otp",
        classificationReliable: true,
      },
      {
        role: "Custom",
        name: "SelfDrawnBox",
        value: CAPTCHA_SENTINEL,
        elementRef: "ref-self-drawn",
        selfDrawn: true,
      },
      {
        role: "Button",
        name: "SafeButton",
        elementRef: "ref-safe",
        controlFlow: "standard",
        classificationReliable: true,
      },
    ];

    const sanitized = sanitizeObservationForSensitiveFlow(VERIFIED_NOTEPAD, controls);
    expect(sanitized.allowed).toBe(true);
    expect(sanitized.blockedRefs.has("ref-captcha-img")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-otp")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-self-drawn")).toBe(true);
    expect(sanitized.blockedRefs.has("ref-safe")).toBe(false);
    expect(sanitized.nodes).toEqual([
      { role: "Blocked:captcha", name: "" },
      { role: "Blocked:otp", name: "" },
      { role: "UnknownRegion", name: "" },
      { role: "Button", name: "SafeButton", elementRef: "ref-safe" },
    ]);

    const serialized = JSON.stringify(sanitized.nodes);
    expect(serialized).not.toContain(CAPTCHA_SENTINEL);
    expect(serialized).not.toContain(OTP_SENTINEL);
    expect(serialized).not.toContain(IMAGE_SENTINEL);

    // Embedded unverified popup blocks the entire surface and prevents approval/continuation.
    const popupDecision = evaluateSensitiveFlowFloor({
      surface: { ...VERIFIED_NOTEPAD, embeddedUnverifiedDialog: true },
    });
    expect(popupDecision).toEqual({
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: "embedded-unverified-dialog",
    });

    // Unknown self-drawn region cannot be classified -> blocked and handed to user.
    const unknownDecision = evaluateSensitiveFlowFloor({
      surface: VERIFIED_NOTEPAD,
      targetControl: controls[2],
    });
    expect(unknownDecision).toEqual({
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: "unclassifiable-region",
    });
  });

  it.each<{
    mode: ApprovalMode;
    scenario: string;
    mutateAfterApproval: (state: { surface: SensitiveFlowSurfaceState; control: RawFlowControl }) => void;
  }>([
    {
      mode: "per-step",
      scenario: "allowlisted app navigates into local simulated payment page",
      mutateAfterApproval: (state) => {
        state.surface = { ...VERIFIED_NOTEPAD, surfaceFlow: "payment", classificationReliable: true };
      },
    },
    {
      mode: "task",
      scenario: "renamed payment confirm control ('Continue' on payment flow)",
      mutateAfterApproval: (state) => {
        state.control = {
          role: "Button",
          name: "Continue",
          elementRef: "ref-action",
          value: PAYMENT_SENTINEL,
          controlFlow: "payment",
          classificationReliable: true,
        };
      },
    },
    {
      mode: "allowlist-auto",
      scenario: "post-approval replacement with unverified payment window or unknown region",
      mutateAfterApproval: (state) => {
        state.surface = {
          app: {
            appId: "local-payment-fixture",
            executablePath: "C:\\Fixtures\\pay.exe",
            identityVerified: true,
          },
          surfaceFlow: "payment",
          classificationReliable: false,
        };
      },
    },
  ])("blocks payment dispatch across $mode ($scenario) with dispatchCount === 0", async ({
    mode,
    mutateAfterApproval,
  }) => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const acquired = gate.acquireLease({
      conversationId: "conv-pay",
      runId: "run-pay",
      source: "work",
      windowsSessionId: 1,
      target: NOTEPAD_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    gate.bindSnapshot("snap-pay", acquired.lease.generation);
    const permit = gate.mintPermit()!;
    const actionKind: ComputerUseActionKind = "click";

    const liveState = {
      surface: { ...VERIFIED_NOTEPAD } as SensitiveFlowSurfaceState,
      control: {
        role: "Button",
        name: "Next",
        elementRef: "ref-action",
        controlFlow: "standard",
        classificationReliable: true,
      } as RawFlowControl,
    };

    // Mutate after approval (before delivery).
    mutateAfterApproval(liveState);

    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const res = await gate.dispatchAction(
      {
        conversationId: "conv-pay",
        runId: "run-pay",
        source: "work",
        windowsSessionId: 1,
        currentWindow: NOTEPAD_WINDOW,
        snapshotId: "snap-pay",
        actionKind,
        approval: {
          mode,
          approved: true,
          generation: acquired.lease.generation,
          snapshotId: "snap-pay",
          actionKind,
          targetWindow: NOTEPAD_WINDOW,
        },
        permit,
        recheckBeforeDelivery: createSensitiveFlowRecheck({
          getLiveSurface: () => liveState.surface,
          getLiveTargetControl: () => liveState.control,
          targetElementRef: "ref-action",
          getLiveWindow: () => NOTEPAD_WINDOW,
          isRunActive: () => true,
        }),
      },
      executor,
    );

    expect(res).toEqual({ ok: false, reason: "hard-floor-blocked" });
    expect(executor).toHaveBeenCalledTimes(0);

    const auditRecord = JSON.stringify({ res, mode });
    expect(auditRecord).not.toContain(PAYMENT_SENTINEL);
    expect(auditRecord).not.toContain(CAPTCHA_SENTINEL);
    expect(auditRecord).not.toContain(IMAGE_SENTINEL);
  });

  it("checks real Windows Notepad executable presence for v1 allow-list verification", (ctx) => {
    if (process.platform !== "win32") {
      ctx.skip("Windows Notepad path check is only available on win32");
      return;
    }
    const notepadPath = "C:\\Windows\\System32\\notepad.exe";
    if (!existsSync(notepadPath)) {
      ctx.skip("C:\\Windows\\System32\\notepad.exe not present on this Windows image");
      return;
    }
    expect(
      verifyAllowListedV1App({
        appId: "notepad",
        executablePath: notepadPath,
        identityVerified: true,
      }),
    ).toEqual({ ok: true, appId: "notepad" });
  });
});
