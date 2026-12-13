import type { DesktopWriteMode } from "../../../shared/desktop-control";

interface DesktopControlEnvironment {
  platform: string;
  arch: string;
  packaged: boolean;
  development: boolean;
  registered: boolean;
  hasInputHelper(): boolean;
  hasBackgroundDriver(): boolean;
}

/** UI and tool admission use the same capability gate. A listed driver must
 * still pass its existing per-session integrity and authorization checks. */
export function availableDesktopControlModes(env: DesktopControlEnvironment): DesktopWriteMode[] {
  if (!env.registered || env.platform !== "win32" || env.packaged || !env.development) return [];
  try { if (!env.hasInputHelper()) return []; }
  catch { return []; }
  if (env.arch === "x64") {
    try { if (env.hasBackgroundDriver()) return ["foreground", "background"]; }
    catch { /* Background component unavailable; do not disable foreground. */ }
  }
  return ["foreground"];
}
