import { expect, it } from "vitest";
import { createInteractiveExecutionExclusion } from "./interactive-execution-exclusion";

it.each(["terminal", "cua"] as const)("reserves the single owner while %s is preparing, until that exact lease releases", owner => {
  const exclusion = createInteractiveExecutionExclusion();
  const first = exclusion.tryAcquire(owner);
  expect(first).not.toBeNull();
  expect(exclusion.tryAcquire("terminal")).toBeNull();
  expect(exclusion.tryAcquire("cua")).toBeNull();

  first!.release();
  const next = exclusion.tryAcquire(owner === "terminal" ? "cua" : "terminal");
  expect(next).not.toBeNull();

  first!.release();
  expect(exclusion.tryAcquire("terminal")).toBeNull();
  expect(exclusion.tryAcquire("cua")).toBeNull();
  next!.release();
  expect(exclusion.tryAcquire("terminal")).not.toBeNull();
});

it("keeps independent isolated owners independent rather than using a process-wide test stub", () => {
  const first = createInteractiveExecutionExclusion();
  const second = createInteractiveExecutionExclusion();
  expect(first.tryAcquire("terminal")).not.toBeNull();
  expect(second.tryAcquire("cua")).not.toBeNull();
  expect(first.tryAcquire("cua")).toBeNull();
});
