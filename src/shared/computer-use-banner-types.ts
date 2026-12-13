export type ComputerUseBannerStatus =
  | "observing"
  | "waiting-approval"
  | "acting"
  | "paused"
  | "unknown-result"
  | "stopped"
  /** Revoked, but the driver did not confirm that its process tree exited; stays visible. */
  | "stop-unconfirmed";

export const COMPUTER_USE_BANNER_STATUS_LABELS: Readonly<Record<ComputerUseBannerStatus, string>> = {
  observing: "观察中",
  "waiting-approval": "等待审批",
  acting: "正在操作",
  paused: "已暂停",
  "unknown-result": "结果未知",
  stopped: "已停止",
  "stop-unconfirmed": "已撤权 · 未确认退出",
};

export interface ComputerUseBannerSnapshot {
  visible: boolean;
  status: ComputerUseBannerStatus;
  label: string;
  appName?: string;
  stopPending: boolean;
  accelerator?: string;
  remainingProcessName?: string;
  manualStopHint?: string;
}

export interface ComputerUseBannerApi {
  getState: () => Promise<ComputerUseBannerSnapshot>;
  requestStop: () => void;
  onStateChanged: (receive: (snapshot: ComputerUseBannerSnapshot) => void) => () => void;
}
