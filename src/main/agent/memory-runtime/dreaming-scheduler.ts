/** One Main-owned, low priority lane. A foreground admission can synchronously revoke its current turn. */
export function createDreamingScheduler(options: {
  /** At most one bounded worker transaction per turn. True requests another independently scheduled page. */
  step(signal: AbortSignal): Promise<boolean>;
  defer?(run: () => void): () => void;
  onError?(): void;
}) {
  const defer = options.defer ?? (run => { const timer = setTimeout(run, 25); timer.unref(); return () => clearTimeout(timer); });
  let closed=false, wanted=false, foreground=0;
  let cancelQueued: (() => void) | undefined, executing: Promise<void> | undefined, controller: AbortController | undefined;
  function schedule() {
    if (closed || !wanted || foreground > 0 || cancelQueued || executing) return;
    cancelQueued = defer(() => {
      cancelQueued = undefined;
      if (closed || foreground > 0 || !wanted) return;
      wanted=false;
      const turn=new AbortController(); controller=turn;
      executing=Promise.resolve().then(async () => {
        if (!turn.signal.aborted && await options.step(turn.signal) && !turn.signal.aborted) wanted=true;
      }).catch(() => { if (!turn.signal.aborted) options.onError?.(); })
        .finally(() => { executing=undefined;controller=undefined;schedule(); });
    });
  }
  return {
    hint() { if (!closed) { wanted=true;schedule(); } },
    enterForeground(): () => void {
      if (closed) return () => {};
      foreground++;
      if (cancelQueued) { cancelQueued();cancelQueued=undefined; }
      if (controller) { wanted=true;controller.abort(); }
      let released=false;
      return () => { if (!released) {released=true;foreground--;if (!closed) {wanted=true;schedule();}} };
    },
    close() { closed=true;wanted=false;cancelQueued?.();cancelQueued=undefined;controller?.abort(); },
    async drain() { await executing; },
  };
}
