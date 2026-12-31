import { describe, expect, it } from "vitest";
import type { FireflyRunTerminalResult } from "../../../shared/run-terminal";
import type { TodoItem } from "./types";
import { isWorkCodeMode, workCodeRecoveryReason } from "./run-continuity";

const pending: TodoItem[] = [{ id: "task", content: "verify", status: "pending" }];
const completed: TodoItem[] = [{ ...pending[0], status: "completed" }];
const continued = (status: FireflyRunTerminalResult["status"], reason?: string,
  errorSource?: FireflyRunTerminalResult["errorSource"], externalEffectsMayContinue=false): FireflyRunTerminalResult =>
  ({ status, reason, errorSource, externalEffectsMayContinue });

describe("ordinary Work/Code recovery eligibility classification", () => {
  it.each(["work", "code"])("classifies resumable terminal evidence in %s", mode => {
    expect(isWorkCodeMode(mode)).toBe(true);
    expect(workCodeRecoveryReason(mode, continued("timeout","run_timeout"), completed)).toBe("timeout");
    expect(workCodeRecoveryReason(mode, continued("timeout","max_rounds"), pending)).toBe("max_rounds");
    expect(workCodeRecoveryReason(mode, continued("runtime_error","E_MODEL_CONNECTION_LOST","model"), completed)).toBe("model_interrupted");
    expect(workCodeRecoveryReason(mode, continued("runtime_error","E_MODEL_REQUEST_TIMEOUT","model"), pending)).toBe("model_interrupted");
    expect(workCodeRecoveryReason(mode, continued("success",undefined,undefined,true), completed)).toBe("unconfirmed_effect");
    expect(workCodeRecoveryReason(mode, continued("runtime_error","E_BACKGROUND_JOB_UNCONFIRMED","tool"), pending,false,true)).toBe("unconfirmed_effect");
    expect(workCodeRecoveryReason(mode, continued("runtime_error","E_BACKGROUND_JOB_UNCONFIRMED","tool"),pending)).toBeUndefined();
    expect(workCodeRecoveryReason(mode, continued("success"), pending)).toBe("unfinished");
    expect(workCodeRecoveryReason(mode, continued("success"), completed)).toBeUndefined();
  });

  it.each(["chat","other",undefined])("does not offer ordinary continuation in %s", mode => {
    expect(isWorkCodeMode(mode)).toBe(false);
    expect(workCodeRecoveryReason(mode, continued("timeout"), pending)).toBeUndefined();
    expect(workCodeRecoveryReason(mode, continued("success",undefined,undefined,true), pending)).toBeUndefined();
  });

  it("does not treat cancellation, refusal, safety failure, or a mismatched error source as continuation", () => {
    for (const result of [
      continued("cancelled","user_cancelled",undefined,true),
      continued("runtime_error","E_PERMISSION_DENIED","tool",true),
      continued("runtime_error","E_MODEL_SAFETY_BLOCKED","model",true),
      continued("runtime_error","E_MODEL_CONNECTION_LOST","runtime",true),
      continued("runtime_error","E_MODEL_HTTP_ERROR","model",true),
    ]) expect(workCodeRecoveryReason("work", result, pending)).toBeUndefined();
    expect(workCodeRecoveryReason("code",continued("timeout"),pending,true)).toBeUndefined();
    expect(workCodeRecoveryReason("work",continued("success"),pending,true)).toBeUndefined();
  });
});
