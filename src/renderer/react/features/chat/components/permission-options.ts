import type { SideFileAccessLevel } from "../../../../../shared/side-session-controls";

export type PermissionLevel = SideFileAccessLevel;
export const PERMISSION_OPTIONS: ReadonlyArray<{ level: PermissionLevel; labelKey: string; descKey: string }> = [
  { level:"read-only", labelKey:"permission.levelReadOnly", descKey:"permission.descReadOnly" },
  { level:"per-action", labelKey:"permission.levelPerAction", descKey:"permission.descPerAction" },
  { level:"full", labelKey:"permission.levelFull", descKey:"permission.descFull" },
];
