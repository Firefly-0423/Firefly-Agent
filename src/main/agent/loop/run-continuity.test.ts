import { describe, expect, it } from "vitest";
import { workCodeRecoveryReason } from "./run-continuity";
import type { FireflyRunTerminalResult } from "../../../shared/run-terminal";

describe("Work and Code continuation eligibility", () => {
  const timedOut = { status: "timeout", reason: "timeout", externalEffectsMayContinue: true } as const;
  const noTools = { status: "success", externalEffectsMayContinue: false } as const;
  const disconnected = { status: "runtime_error", reason: "E_MODEL_CONNECTION_LOST", errorSource: "model", externalEffectsMayContinue: false } as const;
  it.each(["work", "code"] as const)("classifies a recoverable %s checkpoint without changing normal completion", mode => {
    expect(workCodeRecoveryReason(mode, timedOut, [])).toBe("timeout");
    expect(workCodeRecoveryReason(mode, { ...timedOut, reason: "max_rounds" }, [])).toBe("max_rounds");
    expect(workCodeRecoveryReason(mode, disconnected, [])).toBe("model_interrupted");
    expect(workCodeRecoveryReason(mode, { ...noTools, externalEffectsMayContinue: true }, [])).toBe("unconfirmed_effect");
    expect(workCodeRecoveryReason(mode, noTools, [{ id: "step-b", content: "Check build", status: "pending" }])).toBe("unfinished");
    expect(workCodeRecoveryReason(mode, noTools, [{ id: "step-a", content: "Read package", status: "completed" }])).toBeUndefined();
  });
  it("never reopens a user-cancelled or ordinary refused/failed run, or chat mode", () => {
    expect(workCodeRecoveryReason("chat", timedOut, [])).toBeUndefined();
    const notResumable: FireflyRunTerminalResult[] = [
      { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true },
      { status: "runtime_error", reason: "E_TOOL_EXECUTION_FAILED", errorSource: "tool", externalEffectsMayContinue: true },
      { status: "runtime_error", reason: "E_MODEL_HTTP_ERROR", errorSource: "model", externalEffectsMayContinue: true },
    ];
    for (const terminal of notResumable) expect(workCodeRecoveryReason("work", terminal, [])).toBeUndefined();
  });
});
