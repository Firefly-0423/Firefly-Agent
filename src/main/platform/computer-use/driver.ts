/** Platform-only contract. No native handles, MCP names or raw protocol values. */
export type DriverCapability = "listApplications" | "listWindows" | "observe" | "captureWindow"
  | "click" | "typeText" | "pressKey" | "scroll" | "launch" | "focus";
export type DriverReason = "cancelled" | "stale-reference" | "busy" | "unavailable"
  | "protocol-error" | "disconnected" | "safety-not-validated" | "unsupported" | "invalid-input";
export type DriverResult<T> =
  | { state: "rejected-not-delivered"; reason: DriverReason }
  | { state: "delivered" }
  | { state: "confirmed"; value: T }
  | { state: "unknown"; reason: DriverReason };
export interface DriverProbe { capabilities: DriverCapability[]; limitations: string[] }
export interface Application { appRef: string; name: string; running: boolean }
export interface Window { windowRef: string; title: string }
export interface DriverSession { sessionRef: string; generation: number }
export interface Observation {
  snapshotId: string;
  nodes: { role: string; name: string; elementRef?: string }[];
}
/** C must validate and consume a single-use permit at the actual dispatch boundary. */
export interface DispatchPermit { id: string; generation: number }
export interface ActionTarget extends DriverSession {
  snapshotId: string;
  elementRef: string;
  permit: DispatchPermit;
}
export interface StopReport {
  generation: number;
  processExited: boolean;
  /** B owns the direct child only; C must provide native process-tree supervision. */
  processTreeReaped: boolean;
  /** Process name when exit could not be confirmed, for manual recovery guidance. */
  remainingProcessName?: string;
}
export interface ComputerUseDriver {
  probe(signal?: AbortSignal): Promise<DriverResult<DriverProbe>>;
  listApplications(signal?: AbortSignal): Promise<DriverResult<Application[]>>;
  listWindows(signal?: AbortSignal): Promise<DriverResult<Window[]>>;
  open(target: { windowRef: string }, signal?: AbortSignal): Promise<DriverResult<DriverSession>>;
  observe(session: DriverSession, signal?: AbortSignal): Promise<DriverResult<Observation>>;
  captureWindow(session: DriverSession, signal?: AbortSignal): Promise<DriverResult<{ mimeType: "image/png"; pixels: Uint8Array }>>;
  click(target: ActionTarget, signal?: AbortSignal): Promise<DriverResult<void>>;
  typeText(target: ActionTarget & { text: string }, signal?: AbortSignal): Promise<DriverResult<void>>;
  pressKey(target: ActionTarget & { key: string }, signal?: AbortSignal): Promise<DriverResult<void>>;
  scroll(target: ActionTarget & { direction: "up" | "down" | "left" | "right"; amount: number }, signal?: AbortSignal): Promise<DriverResult<void>>;
  launch?(target: { appRef: string; permit: DispatchPermit }, signal?: AbortSignal): Promise<DriverResult<void>>;
  focus?(target: DriverSession & { permit: DispatchPermit }, signal?: AbortSignal): Promise<DriverResult<void>>;
  cancel(): Promise<void>;
  close(): Promise<StopReport>;
  emergencyStop(): Promise<StopReport>;
}
