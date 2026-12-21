import { digestInvocation } from "./external-recovery-identity";
import { CALL } from "../../tooling/registry/disclosure-catalog";
import type { UncertainEffect, AgentState } from "./types";

export function isNonWritingDesktopCall(toolName: string, args: Record<string, unknown> | undefined): boolean {
  return toolName === "computer_use_desktop" && !!args && Object.keys(args).length === 1
    && (args.kind === "observe" || args.kind === "finish");
}

export function findBlockingUncertainEffect(state: AgentState, fingerprint: string, toolName?: string, externalWrite=false): UncertainEffect | undefined {
  return state.uncertainEffects.find((entry) => {
    if (entry.fingerprint === fingerprint || (entry.fingerprint.startsWith("sha256:") && entry.fingerprint===digestInvocation(fingerprint))) return true;
    if(externalWrite && entry.argumentsUnavailable===true && entry.toolName===CALL)return true;
    return entry.argumentsUnavailable === true && entry.toolName === toolName;
  });
}
export function isBlockedByUncertainEffect(state: AgentState, fingerprint: string, toolName?: string): boolean {
  const blocker = findBlockingUncertainEffect(state, fingerprint, toolName);
  return blocker !== undefined;
}
export function resolveUncertainEffect(state: AgentState, toolCallId: string): void {
  state.uncertainEffects = state.uncertainEffects.filter((entry) => entry.toolCallId !== toolCallId);
}
