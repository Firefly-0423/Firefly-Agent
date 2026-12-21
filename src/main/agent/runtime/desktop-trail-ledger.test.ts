import { describe, expect, it, vi } from "vitest";
import { createDesktopTrailLedger, type DesktopReplaySink } from "./desktop-trail-ledger";

describe("desktop-trail-ledger", () => {
  it("records only non-sensitive structured receipts with zero screenshot persistence by default", () => {
    let clock = 1_000;
    const ledger = createDesktopTrailLedger({ runId: "run-1", mode: "foreground", now: () => ++clock });
    expect(ledger.replayEnabled).toBe(false);

    const entry = ledger.record({
      step: 1,
      actionKind: "click",
      coords: { x: 100.8, y: 200.2 },
      targetRole: "button",
      outcomeState: "delivered",
      stalled: false,
    });
    expect(entry).toEqual({
      step: 1,
      timestamp: 1_001,
      mode: "foreground",
      actionKind: "click",
      coords: { x: 100, y: 200 },
      targetRole: "button",
      outcomeState: "delivered",
    });

    // Extra runtime fields like text / key / elementRef must never leak into the receipt.
    const rawWithSecrets = {
      step: 2,
      actionKind: "type" as const,
      outcomeState: "confirmed" as const,
      verification: "exact_text_readback" as const,
      targetRole: "password input",
      text: "super-secret-value",
      key: "ctrl+s",
      elementRef: "ref-token-123",
    };
    const typed = ledger.record(rawWithSecrets);
    const serialized = JSON.stringify(typed);
    expect(serialized).not.toContain("super-secret-value");
    expect(serialized).not.toContain("ctrl+s");
    expect(serialized).not.toContain("ref-token-123");
    expect(serialized).not.toContain("password");
    expect(typed.targetRole).toBeUndefined();
    expect(typed.verification).toBe("exact_text_readback");

    // Default replay is disabled even if called.
    expect(ledger.recordReplayFrame({
      step: 1,
      png: Buffer.from([1, 2, 3]),
      width: 10,
      height: 10,
      isPrivate: false,
      isSensitive: false,
    })).toBe(false);
  });

  it("produces folded frozen summaries and tracks stalled / unknown counts", () => {
    const ledger = createDesktopTrailLedger({ runId: "run-2", mode: "background", maxEntries: 2, now: () => 500 });
    ledger.record({ step: 0, actionKind: "observe", outcomeState: "observed" });
    ledger.record({ step: 1, actionKind: "click", targetRole: "button", outcomeState: "delivered", stalled: true });
    ledger.record({ step: 2, actionKind: "key", outcomeState: "unknown" });

    const summary = ledger.summary();
    expect(summary).toBeDefined();
    expect(summary!.runId).toBe("run-2");
    expect(summary!.totalSteps).toBe(3);
    expect(summary!.entries).toHaveLength(2);
    expect(summary!.lastStep.outcomeState).toBe("unknown");
    expect(summary!.stalled).toBe(true);
    expect(summary!.unknownCount).toBe(1);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(Object.isFrozen(summary!.entries)).toBe(true);
  });

  it("requires explicit localOnly: true and positive ttlMs for optional replay sink, and rejects private/sensitive frames", () => {
    const write = vi.fn();

    const invalidRemote = createDesktopTrailLedger({
      runId: "r1",
      mode: "foreground",
      replay: {
        enabled: true,
        sink: { localOnly: false as unknown as true, ttlMs: 1000, write },
      },
    });
    expect(invalidRemote.replayEnabled).toBe(false);

    const invalidTtl = createDesktopTrailLedger({
      runId: "r2",
      mode: "foreground",
      replay: {
        enabled: true,
        sink: { localOnly: true, ttlMs: 0, write },
      },
    });
    expect(invalidTtl.replayEnabled).toBe(false);

    const validSink: DesktopReplaySink = { localOnly: true, ttlMs: 5_000, write };
    const enabled = createDesktopTrailLedger({
      runId: "r3",
      mode: "foreground",
      now: () => 2_000,
      replay: { enabled: true, sink: validSink },
    });
    expect(enabled.replayEnabled).toBe(true);

    // Reject private frame
    expect(enabled.recordReplayFrame({
      step: 1, png: Buffer.from([1]), width: 10, height: 10, isPrivate: true, isSensitive: false,
    })).toBe(false);
    // Reject sensitive frame
    expect(enabled.recordReplayFrame({
      step: 2, png: Buffer.from([1]), width: 10, height: 10, isPrivate: false, isSensitive: true,
    })).toBe(false);
    expect(write).not.toHaveBeenCalled();

    // Accept non-private, non-sensitive frame with TTL
    expect(enabled.recordReplayFrame({
      step: 3, png: Buffer.from([9, 8]), width: 80, height: 60, isPrivate: false, isSensitive: false,
    })).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).toMatchObject({
      step: 3,
      timestamp: 2_000,
      mode: "foreground",
      width: 80,
      height: 60,
      expiresAt: 7_000,
    });
  });

  it("safely swallows sync and async errors from recordTrail callback and replay sink", async () => {
    const sinkWrite = vi.fn().mockRejectedValueOnce(new Error("disk full"));
    const ledger = createDesktopTrailLedger({
      runId: "r4",
      mode: "foreground",
      replay: { enabled: true, sink: { localOnly: true, ttlMs: 1000, write: sinkWrite } },
    });
    ledger.record({ step: 1, actionKind: "click", outcomeState: "delivered" });

    expect(() => ledger.emitSummary(() => { throw new Error("log exploded"); })).not.toThrow();
    expect(() => ledger.recordReplayFrame({
      step: 1, png: Buffer.from([1]), width: 10, height: 10, isPrivate: false, isSensitive: false,
    })).not.toThrow();

    await Promise.resolve();
    expect(sinkWrite).toHaveBeenCalledOnce();
  });
});
