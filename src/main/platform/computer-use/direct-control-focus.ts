import { sameWindowIdentity } from "./lease-gate";
import type { VerifiedForegroundTarget } from "./observe-target";

interface ApprovalFocus {
  target: VerifiedForegroundTarget;
  signal: AbortSignal;
  readTarget(): Promise<VerifiedForegroundTarget | null>;
  /** Main must recognize the exact prompt for this run, never all app windows. */
  isApprovalForeground(): boolean;
  /** Includes takeover, revocation and desktop checks maintained by Main. */
  isCurrent(): boolean;
}

function sameTarget(a: VerifiedForegroundTarget, b: VerifiedForegroundTarget): boolean {
  return sameWindowIdentity(a, b) === null && a.appId === b.appId
    && a.verifiedAppId === a.appId && b.verifiedAppId === b.appId
    && a.verifiedApp.identityVerified === true && b.verifiedApp.identityVerified === true
    && a.verifiedApp.appId === a.appId && b.verifiedApp.appId === b.appId
    && !!a.verifiedApp.executablePath && a.verifiedApp.executablePath === b.verifiedApp.executablePath
    && a.verifiedApp.packageFamilyName === b.verifiedApp.packageFamilyName;
}

// Never steal focus. This observation does not authorize input: native delivery must
// independently revalidate the foreground desktop, window and UIA surface.
export function waitForApprovedForeground(input: ApprovalFocus): Promise<VerifiedForegroundTarget | null> {
  return new Promise(resolve => {
    const deadline = performance.now() + 1500;
    let done = false;
    let probing = false;
    function finish(value: VerifiedForegroundTarget | null) {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timeout);
      input.signal.removeEventListener("abort", stop);
      resolve(value);
    }
    function stop() { finish(null); }
    function current() {
      return !done && !input.signal.aborted && performance.now() < deadline && input.isCurrent();
    }
    async function check() {
      try {
        if (!current()) return stop();
        if (probing) return;
        probing = true;
        const wasPrompt = input.isApprovalForeground();
        const observed = await input.readTarget();
        probing = false;
        if (!current()) return stop();
        if (observed) {
          return finish(sameTarget(input.target, observed) && !input.isApprovalForeground() ? observed : null);
        }
        if (!wasPrompt || !input.isApprovalForeground()) stop();
      } catch {
        stop();
      }
    }
    const timeout = setTimeout(stop, 1500);
    const poll = setInterval(() => void check(), 50);
    input.signal.addEventListener("abort", stop, { once: true });
    void check();
  });
}

interface PetOverlay {
  isDestroyed(): boolean;
  isVisible(): boolean;
  hide(): void;
  showInactive(): void;
}

// For Main's dedicated pet window only. Never hide the stop banner or approval UI.
export async function withLive2DHidden<T>(
  window: PetOverlay | null | undefined,
  work: () => Promise<T>,
  shouldRestore: () => boolean = () => true,
): Promise<T> {
  if (!window || window.isDestroyed() || !window.isVisible()) return work();
  try {
    window.hide();
    if (!window.isDestroyed() && window.isVisible()) throw new Error("overlay-still-visible");
    return await work();
  } finally {
    if (!window.isDestroyed() && !window.isVisible() && shouldRestore()) window.showInactive();
  }
}
