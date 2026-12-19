import { describe, expect, it } from "vitest";
import { resolveContextPolicy } from "./context-policy";

describe("Main context admission policy", () => {
  it("does not use the 367K soft trigger as the 1M model's hard admission threshold", () => {
    expect(resolveContextPolicy({ modelPhysicalWindow: 1_000_000 })).toEqual({
      hardWindowTokens: 1_000_000, hardUsableInputTokens: 991_296,
      effectiveSoftWindow: 400_000, softCompactTriggerTokens: 367_000,
      reservedOutputTokens: 8192, safetyMarginTokens: 512,
    });
  });
  it.each([
    [{ runOverrideTokens: 300_000, sessionTargetCompactTokens: 310_000, profileTargetCompactTokens: 320_000, globalTargetCompactTokens: 330_000 }, 300_000],
    [{ sessionTargetCompactTokens: 310_000, profileTargetCompactTokens: 320_000, globalTargetCompactTokens: 330_000 }, 310_000],
    [{ profileTargetCompactTokens: 320_000, globalTargetCompactTokens: 330_000 }, 320_000],
    [{ runOverrideTokens: -1, globalTargetCompactTokens: 330_000 }, 330_000],
    [{ runOverrideTokens: 1_200_000 }, 1_000_000],
  ] as const)("picks the first valid soft target %j without changing hard capacity", (targets, expected) => {
    expect(resolveContextPolicy({ modelPhysicalWindow: 1_000_000, ...targets })).toMatchObject({
      hardWindowTokens: 1_000_000, hardUsableInputTokens: 991_296, effectiveSoftWindow: expected,
      softCompactTriggerTokens: expected - 33_000,
    });
  });
  it("caps only the explicit CUA scope at 64Ki, and still honors a smaller proven Ollama allocation", () => {
    const base = { modelPhysicalWindow: 1_000_000, runOverrideTokens: 400_000 };
    expect(resolveContextPolicy(base).hardWindowTokens).toBe(1_000_000);
    expect(resolveContextPolicy({ ...base, scope: "cua" }).hardWindowTokens).toBe(65_536);
    expect(resolveContextPolicy({ ...base, scope: "cua", ollamaRuntimeCapacity: 32_000 })).toMatchObject({
      hardWindowTokens: 32_000, effectiveSoftWindow: 32_000, hardUsableInputTokens: 23_296, softCompactTriggerTokens: 23_296,
    });
  });
  it("reserves input on the smallest verified local context", () => {
    expect(resolveContextPolicy({ modelPhysicalWindow: 128 })).toMatchObject({
      hardUsableInputTokens: 88, reservedOutputTokens: 32, safetyMarginTokens: 8,
    });
  });
});
