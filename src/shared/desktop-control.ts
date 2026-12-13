export type DesktopWriteMode = "foreground" | "background";
export interface DesktopGrant {
  readonly mode: "readonly" | DesktopWriteMode;
  readonly grantedAt: number;
  readonly expiresAt: number;
  readonly surface?: "display";
}

export type DesktopMode = DesktopGrant["mode"];
export interface DesktopControlRecord extends DesktopGrant {
  readonly selectedMode: DesktopMode;
}
/** UI mode is a preference, not an authority or a proof accepted by Main. */
export interface DesktopControlStatus {
  readonly mode: DesktopMode;
  readonly grantStatus: "readonly" | "pending" | "active";
  readonly grantedAt: number;
  readonly expiresAt: number;
}

export interface DesktopControlSettingsStatus extends DesktopControlStatus {
  readonly availableModes: readonly DesktopWriteMode[];
}
