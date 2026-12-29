import {resolveChildModelSection} from "../loop/child-model-section";
import {scopedSkillSections} from "../../model/prompt/skill-context";
import type { AgentExecuteRequest, AgentExecuteResult } from "../loop/run-ports";
export type { AgentExecuteRequest, AgentExecuteResult };
import type { AcquireAgentSessionInput } from "../tasks/agent-session-registry";
import { getStorageContext } from "../../base/storage/storage-context";
import { getAgentRunStore } from "../loop/run-store";
import { prepareAgentRunRecovery } from "../loop/run-recovery";
import { randomUUID } from "node:crypto";
import { createModelExecutionRecorder } from "../loop/model-execution-evidence";
import type { TaskWriteEvidence, ModelExecutionEvent } from "../../../shared/agent-execution-evidence";
import type { AgentProfile } from "../../../shared/agent-profile";
import type { TaskDelegationPresentation, TaskSessionStatus, TaskTranscriptMessage } from "../../../shared/task-session";
import { AgentSessionRegistry } from "../tasks/agent-session-registry";
import { taskCharacterLeasePool, type TaskCharacterLeasePool } from "../tasks/task-character-pool";
import type { TaskSessionStore } from "../tasks/task-session-store";
import { resolveSpecialistModelProfile, type AgentModelRoutingSettings } from "../../model/config/agent-model-routing";
import { buildSkillCatalog, buildAutoInjectedSkillContext } from "../../knowledge/skills/skill-catalog";
import { skillRegistry } from "../../knowledge/skills/skill-registry";
import { resolveAgentCapabilities } from "./agent-capabilities";
import { runChildSession } from "./child-session-runtime";
import type { ChildSessionParent, DelegationScope } from "./child-session-types";
import type { runAgentLoop } from "../loop/agent-loop";
import { createAbortError } from "../../base/utils/abort-utils";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { toolOutputRecordId, toolOutputResultRef } from "../loop/tool-output/file-tool-output-store";
import { buildDelegationContract, DELEGATED_BUILTINS, describeDelegationContract, MAX_RESEARCH_ROUTES } from "../loop/delegation-contract";
import { resolveHarnessTier } from "../loop/turn-meter";

// Presentation only. Every lane uses the same admitted Researcher capability,
// regardless of the skin, matching the existing scheduler's three-partner pool.
const researchPortraits = ["大黑塔", "丹恒", "知更鸟"] as const;

export function createAgentExecutor(input: {
  parent: ChildSessionParent;
  store: TaskSessionStore;
  profiles: readonly AgentProfile[];
  modelSettings: AgentModelRoutingSettings;
  /** Main's existing plugin model.run admission; never inferred from the model's intent. */
  admittedPluginPartners?: boolean;
  runLoop?: typeof runAgentLoop;
  runStore?: import("../loop/run-store").AgentRunStore;
  characterPool?: Pick<TaskCharacterLeasePool, "acquire">;
  onLifecycle?: (event: TaskDelegationPresentation) => void;
}): (request: AgentExecuteRequest, delegationScope?: DelegationScope) => Promise<AgentExecuteResult> {
  const registry = new AgentSessionRegistry(input.store);
  const modelExecutionRecorder = input.parent.modelExecutionRecorder ?? createModelExecutionRecorder(
    { domainId: randomUUID(), now: () => performance.now() }, () => undefined,
  );
  return async (request, delegationScope) => {
    if (input.parent.signal?.aborted) throw createAbortError();
    const profile = input.profiles.find(entry => entry.id === request.agentId);
    if (!profile) throw new Error("AGENT_NOT_FOUND");
    if (!request.prompt.trim()) throw new Error("AGENT_PROMPT_REQUIRED");
    const route = delegationScope?.researchRoute;
    const taskBudget = currentTaskModelBudget();
    if (route !== undefined && (!Number.isInteger(route) || route < 0 || route >= MAX_RESEARCH_ROUTES
      || request.intent?.capability !== "researcher" || request.intent.toolCallId !== delegationScope?.toolCallId
      || input.admittedPluginPartners || !taskBudget || !input.parent.resolvedWorkspaceRoot || !input.parent.executionCoordinator)) {
      throw new Error("AGENT_RESEARCH_ROUTE_UNAVAILABLE");
    }
    const capabilities = resolveAgentCapabilities(profile, input.parent.mode, input.parent.tools, input.parent.capabilities?.skills ?? []);
    const skillBodies = new Map<string, string>();
    for (const skill of capabilities.skills) {
      if (!skill.enabled || skill.manifest?.autoInject !== true) continue;
      const body = skillRegistry.getBody(skill.id);
      if (!body?.trim()) throw new Error("AGENT_SKILL_BODY_UNAVAILABLE");
      skillBodies.set(skill.id, body);
    }
    const skillContext = buildAutoInjectedSkillContext([...capabilities.skills], id => skillBodies.get(id) ?? null);
    const model = resolveSpecialistModelProfile(input.modelSettings, profile.id, profile.modelProfile);
    let prompt = request.prompt;
    if (request.intent) {
      const { intent } = request;
      const ownMode = input.parent.mode;
      const isSupported = (intent.capability === "researcher" && profile.id === "research")
        || (intent.capability === "coder" && profile.id === "implementation");
      const budget = taskBudget ? "shared-parent" : input.admittedPluginPartners ? "plugin-run-policy" : undefined;
      if (!isSupported || (ownMode !== "work" && ownMode !== "code") || !budget ||
        !input.parent.toolOutputStore || !intent.toolCallId) throw new Error("AGENT_CONTRACT_UNAVAILABLE");
      const recordId = toolOutputRecordId(input.parent.parentConversationId, input.parent.parentRunId, intent.toolCallId);
      const contract = buildDelegationContract(intent, {
        mode: ownMode, boundWorkspace: Boolean(input.parent.resolvedWorkspaceRoot),
        allowedTools: [...capabilities.tools.map(tool => tool.id), ...DELEGATED_BUILTINS],
        resultRef: toolOutputResultRef(recordId), budget, effort: resolveHarnessTier(model, model.harnessTier),
      });
      prompt = describeDelegationContract(contract);
    }
    // Restore only factual interruption state from the real prior run. A new run
    // receives fresh source capabilities; this audit projection authorizes no send.
    const sessionInput: AcquireAgentSessionInput = {
      agentId: profile.id, modelProfile: profile.modelProfile, savedModelProfileId: model.id,
      parentConversationId: input.parent.parentConversationId, parentRunId: input.parent.parentRunId,
      mode: input.parent.mode, resolvedWorkspaceRoot: input.parent.resolvedWorkspaceRoot ?? "",
      description: profile.role, prompt,
    };
    const previous = route === undefined ? registry.getPersistent(sessionInput) : undefined;
    let recoverRunId: string | undefined;
    if (previous && (previous.status === "interrupted" || previous.recoveryRunId)) {
      const recoveryStore = input.runStore ?? (input.parent.backgroundMemory ? getAgentRunStore(getStorageContext().dataRoot) : undefined);
      const priorId = previous.recoveryRunId ?? previous.childRunId;
      const priorRun = recoveryStore?.get(priorId);
      if (!priorRun) throw Error("AGENT_RECOVERY_EVIDENCE_UNAVAILABLE");
      if (priorRun.conversationId !== previous.id || priorRun.runId !== priorId) throw Error("AGENT_RECOVERY_EVIDENCE_MISMATCH");
      if (priorRun) {
        if (priorRun.status === "running" || priorRun.status === "interrupted") recoverRunId = priorId;
        const section=resolveChildModelSection(priorRun,id=>recoveryStore?.get(id));
        const recovered = prepareAgentRunRecovery({ ...section??priorRun, status: "interrupted" }, {
          workspaceRoot: input.parent.resolvedWorkspaceRoot, provider: model.provider, model: model.model, enabledToolIds: capabilities.tools.map(tool => tool.id),
        });
        const instructionIndex = previous.messages.map(message => message.role).lastIndexOf("user");
        const prefix = instructionIndex >= 0 ? previous.messages.slice(0, instructionIndex) : previous.messages;
        const effects = [...previous.uncertainEffects ?? []];
        for (const effect of recovered.state.uncertainEffects) {
          const existing = effects.find(entry => entry.id === effect.id);
          if (!existing) effects.push(effect);
          else if (effect.argumentsUnavailable === true) existing.argumentsUnavailable = true;
        }
        input.store.checkpoint(previous.id, {
          ...(previous.recoveryRunId || section ? {} : { messages: [...prefix, ...recovered.messages] as TaskTranscriptMessage[] }),
          uncertainEffects: effects, recoveryRunId: recoverRunId ?? null,
        });
      }
    }
    const nickname = route === undefined ? profile.nickname : researchPortraits[route % researchPortraits.length]!;
    const lease = (input.characterPool ?? taskCharacterLeasePool).acquire(input.parent.parentConversationId, nickname);
    let session;
    try {
      session = route === undefined ? registry.acquire(sessionInput) : registry.createIsolated(sessionInput);
    } catch (error) {
      lease.release();
      throw error;
    }
    const result = await runChildSession({
      ...input, session, lease, delegationScope, recoverRunId, prompt, description: request.intent?.objective ?? request.prompt,
      publicRolePrompt:profile.systemPrompt,
      systemPrompt: [profile.systemPrompt, scopedSkillSections(buildSkillCatalog([...capabilities.skills]), skillContext)].filter(Boolean).join("\n\n"),
      tools: [...capabilities.tools],
      config: { totalTimeoutMs: profile.timeoutMs, ...(model.contextWindowTokens ? { contextWindowTokens: model.contextWindowTokens } : {}) },
      parent: {
        ...input.parent, capabilities, includeInteractiveTools: false, modelExecutionRecorder,
        vendorConfig: vendorConfigFromSettings(model),
      },
    });
    return { agentId: profile.id, sessionId: result.taskId, status: result.status, text: result.text,
      ...(result.writes ? { writes: result.writes } : {}), ...(result.executionEvents ? { executionEvents: result.executionEvents } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  };
}
