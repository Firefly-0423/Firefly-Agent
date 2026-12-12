import { randomBytes } from "node:crypto";
import { SPECIALIST_AGENTS } from "../../../shared/specialist-agents";
import type { TaskDelegationPresentation } from "../../../shared/task-session";
import { resolveSpecialistModelProfile, type AgentModelRoutingSettings } from "../../model/config/agent-model-routing";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { runAgentLoop } from "../loop/agent-loop";
import { taskCharacterLeasePool } from "../tasks/task-character-pool";
import type { TaskSessionStore } from "../tasks/task-session-store";
import { runChildSession } from "./child-session-runtime";
import { acceptsDesktopProposal, type OperatorSymbol } from "../tools/desktop-operator";

// Use the configured planning specialist and the existing Work child lifecycle,
// but never resume general specialist history or inherit parent memory or tools.
export async function runDesktopProposalChild(input: {
  conversationId: string; runId: string; operator: OperatorSymbol; signal: AbortSignal;
  store: TaskSessionStore; modelSettings: AgentModelRoutingSettings;
  onLifecycle(event: TaskDelegationPresentation): void;
}): Promise<string | null> {
  const specialist = SPECIALIST_AGENTS.find(agent => agent.id === "strategy-planning");
  if (!specialist || input.signal.aborted) return null;
  const model = resolveSpecialistModelProfile(input.modelSettings, specialist.id, specialist.modelProfile);
  const vendorConfig = vendorConfigFromSettings(model);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15000)]);
  const lease = taskCharacterLeasePool.acquire(input.conversationId, specialist.nickname);
  const description = "桌面操作 · 仅提出计算步骤";
  let session;
  try {
    session = input.store.createAgent({
      sessionId: "agent-" + randomBytes(32).toString("hex"),
      parentConversationId: input.conversationId, parentRunId: input.runId, mode: "work",
      agent: { id: "desktop-operator", modelProfile: specialist.modelProfile, savedModelProfileId: model.id },
      prompt: input.operator, description,
    });
  } catch (error) { lease.release(); throw error; }
  const systemPrompt = "Propose calculator steps only. Return a JSON string array: clear, left, the requested arithmetic operation (add/subtract/multiply/divide), right, equals. Use those exact names. No prose or tools.";
  const result = await runChildSession({
    store: input.store, session, lease, description, prompt: input.operator, systemPrompt,
    tools: [], onLifecycle: input.onLifecycle,
    parent: { parentConversationId: input.conversationId, parentRunId: input.runId, mode: "work",
      signal, vendorConfig, systemPrompt, tools: [], includeInteractiveTools: false,
      checkPermission: async () => false, revalidateToolPermission: () => false },
    config: { maxRounds: 1, totalTimeoutMs: 15000, modelRequestTimeoutMs: 14000 },
    runLoop: async options => {
      let attempted = false;
      const answer = await runAgentLoop({ ...options, allowedBuiltinToolIds: new Set(),
        onToolsPlanned: () => { attempted = true; }, onToolLifecycle: () => { attempted = true; },
        onCheckpoint: undefined, onEvent: () => {},
      });
      if (signal.aborted || attempted || answer.failure || answer.terminateReason || answer.terminated || (answer.terminal && answer.terminal.status !== "success")
        || !acceptsDesktopProposal(input.operator, answer.finalAnswer)) throw new Error("DESKTOP_PROPOSAL_REJECTED");
      return answer;
    },
  });
  return !signal.aborted && result.status === "completed" ? result.text : null;
}
