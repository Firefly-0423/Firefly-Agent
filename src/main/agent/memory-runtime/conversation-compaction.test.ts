import { describe, expect, it } from "vitest";
import { canCompactIdle } from "./conversation-compaction";

describe("idle compaction eligibility", () => {
  const eligible = { temporary: false, running: false, idleMs: 3_600_000, tokens: 200_001, newTurns: 1 };
  it.each([
    ["one millisecond short", { idleMs: 3_599_999 }, false],
    ["exactly one hour", {}, true],
    ["one millisecond over", { idleMs: 3_600_001 }, true],
    ["future timestamp", { idleMs: -1 }, false],
    ["invalid timestamp", { idleMs: Infinity }, false],
    ["one token below", { tokens: 199_999 }, false],
    ["exactly 200K", { tokens: 200_000 }, false],
    ["one token over", { tokens: 200_001 }, true],
    ["unknown token count", { tokens: NaN }, false],
    ["all eligible turns covered", { newTurns: 0 }, false],
    ["rewound prefix", { newTurns: -1 }, false],
    ["active run", { running: true }, false],
    ["temporary session", { temporary: true }, false],
  ] as const)("%s -> %j -> %s", (_case, changes, expected) => {
    expect(canCompactIdle({ ...eligible, ...changes })).toBe(expected);
  });
});
