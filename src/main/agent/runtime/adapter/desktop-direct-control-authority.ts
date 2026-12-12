import type { DirectControlToolPort, DirectControlToolRequest } from "../../tools/computer-use-direct-tool";

export interface DesktopDirectControlAuthority extends DirectControlToolPort {
  stopUncertainRun(request: DirectControlToolRequest): void;
  authorize(request: DirectControlToolRequest, isCurrent: () => boolean): Promise<boolean>;
}
type Binding = Pick<DirectControlToolRequest, "conversationId" | "mode" | "runId">;
type DesktopRun = Binding & { readonly authority: DesktopDirectControlAuthority; readonly isCurrent: () => boolean };
const capabilities = new WeakMap<object, DesktopRun>();

/** Only Main's authenticated desktop bridge may issue this opaque, single-use run token. */
export function issueDesktopDirectControlCapability(run: DesktopRun): object {
  const token = Object.freeze({});
  capabilities.set(token, Object.freeze({ ...run }));
  return token;
}
export function hasDesktopDirectControlCapability(token: object | undefined, binding: Binding): boolean {
  const run = token && capabilities.get(token);
  return !!run && run.runId === binding.runId && run.conversationId === binding.conversationId && run.mode === binding.mode;
}
export function takeDesktopDirectControlCapability(token: object | undefined, binding: Binding): DesktopRun | undefined {
  if (!token) return;
  const run = capabilities.get(token);
  capabilities.delete(token);
  if (run && run.runId === binding.runId && run.conversationId === binding.conversationId && run.mode === binding.mode) return run;
}
