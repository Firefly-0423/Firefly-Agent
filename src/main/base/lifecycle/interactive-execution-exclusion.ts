export type InteractiveExecutionKind = "terminal" | "cua";

export interface InteractiveExecutionLease {
  release(): void;
}

/** Main owns one synchronous reservation across preparation, use and confirmed cleanup. */
export function createInteractiveExecutionExclusion() {
  let holder: Readonly<{kind: InteractiveExecutionKind}> | undefined;
  return {
    tryAcquire(kind: InteractiveExecutionKind): InteractiveExecutionLease | null {
      if (holder) return null;
      const captured = Object.freeze({ kind });
      holder = captured;
      return Object.freeze({
        release() {
          if (holder === captured) holder = undefined;
        },
      });
    },
  };
}
