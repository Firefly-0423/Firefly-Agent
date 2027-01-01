import { getLocalReviewModels } from "./local-review-profiles";
import { modelChoiceRows, type SavedModelProfile } from "./model-catalog";
import { SPECIALIST_AGENTS, specialistModelOwner, type AgentRoutingView, type AgentRoutingUpdate } from "../../../shared/specialist-agents";

export interface AgentModelRoutingSettings {
  modelProfiles?: SavedModelProfile[];
  defaultModelProfileId?: string;
  agentModelProfiles?: Record<string, string>;
  dedicatedModelProfiles?: Record<string, string>;
  specialistModelProfiles?: Record<string, string>;
}

export function normalizeAgentModelProfiles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([name, profileId]) =>
    name.trim() && typeof profileId === "string" && profileId.trim()
      ? [[name, profileId.trim()]] : []));
}

/**
 * A route with its own binding uses that profile; every other route follows the saved default model, so the ordinary
 * companions work as soon as one model is set up and only the ones the user changes run on something else.
 * Legacy overrides for retired specialist IDs (e.g. "security-governance") are safely ignored.
 * There is no silent "first profile" fallback: without a saved default the route stays unconfigured.
 */
export function resolveAgentModelProfile(settings: AgentModelRoutingSettings, route: string): SavedModelProfile {
  const routes = normalizeAgentModelProfiles(settings.agentModelProfiles);
  const profileId = Object.hasOwn(routes, route) ? routes[route] : settings.defaultModelProfileId;
  if (!profileId) throw new Error("AGENT_MODEL_ROUTE_UNCONFIGURED");
  const profile = settings.modelProfiles?.find(entry => entry.id === profileId);
  if (!profile) throw new Error("AGENT_MODEL_PROFILE_NOT_FOUND");
  if (!profile.provider?.trim() || !profile.baseUrl?.trim() || !profile.model?.trim()) {
    throw new Error("AGENT_MODEL_PROFILE_INCOMPLETE");
  }
  return { ...profile, ...(profile.reasoning ? { reasoning: { ...profile.reasoning } } : {}) };
}

export function resolveSpecialistModelProfile(
  settings: AgentModelRoutingSettings, agentId: string, route: string,
): SavedModelProfile {
  const overrides = normalizeAgentModelProfiles(settings.specialistModelProfiles);
  if (!Object.hasOwn(overrides, agentId)) return resolveAgentModelProfile(settings, route);
  return resolveAgentModelProfile({ ...settings, agentModelProfiles: { [route]: overrides[agentId] } }, route);
}

export function getAgentRoutingView(settings: AgentModelRoutingSettings): AgentRoutingView {
  const routes = normalizeAgentModelProfiles(settings.agentModelProfiles);
  const overrides = normalizeAgentModelProfiles(settings.specialistModelProfiles);
  const choices = modelChoiceRows(settings.modelProfiles ?? []);
  const bindingIds = new Map(choices.map(({profile,bindingId}) => [profile.id,bindingId]));
  const displayId = (id?: string) => id && (bindingIds.get(id) ?? id);
  const profiles = choices.map(({profile,bindingId}) => {
    const name = profile.displayName || profile.provider;
    const label = !name || name === profile.model ? profile.model : [name, profile.model].filter(Boolean).join(" · ");
    return { id: bindingId, label };
  });
  const localReviewProfileIds = getLocalReviewModels(settings.modelProfiles ?? []).map(model => model.profileId);
  const labelCounts = new Map<string, number>();
  for (const profile of profiles) labelCounts.set(profile.label, (labelCounts.get(profile.label) ?? 0) + 1);
  return {
    localReviewProfileIds,
    profiles: profiles.map(profile => ({ ...profile, label: labelCounts.get(profile.label)! > 1 ? `${profile.label} [${profile.id}]` : profile.label })),
    routes: [...new Set(SPECIALIST_AGENTS.map(agent => agent.modelProfile))].map(id => ({ id, profileId: displayId(routes[id]) })),
    agents: SPECIALIST_AGENTS.map(agent => {
      const owner = specialistModelOwner(agent.id);
      if (owner) {
        // 旧的普通角色绑定没有通过独立入口确认，不能自动激活。
        const id = displayId(settings.dedicatedModelProfiles?.[agent.id]);
        if (!id) return { ...agent };
        const available = owner === "localReview" ? localReviewProfileIds.includes(id) : profiles.some(p => p.id === id);
        return { ...agent, overrideProfileId: id, ...(available ? { effectiveProfileId: id } : { error: "AGENT_MODEL_PROFILE_NOT_FOUND" }) };
      }
      const entry = { ...agent, overrideProfileId: displayId(overrides[agent.id]) };
      try {
        return { ...entry, effectiveProfileId: displayId(resolveSpecialistModelProfile(settings, agent.id, agent.modelProfile).id) };
      } catch (error) {
        return { ...entry, error: error instanceof Error ? error.message : "AGENT_MODEL_ROUTE_UNAVAILABLE" };
      }
    }),
  };
}

export function updateAgentRouting(settings: AgentModelRoutingSettings, input: unknown): Partial<AgentModelRoutingSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_AGENT_ROUTING_UPDATE");
  const update = input as Partial<AgentRoutingUpdate>;
  if (Object.keys(input).some(key => !["kind", "id", "profileId"].includes(key))
    || (update.kind !== "agent" && update.kind !== "route") || typeof update.id !== "string"
    || (update.profileId !== null && (typeof update.profileId !== "string" || !update.profileId.trim()))) {
    throw new Error("INVALID_AGENT_ROUTING_UPDATE");
  }
  const known = update.kind === "agent" ? SPECIALIST_AGENTS.some(agent => agent.id === update.id)
    : SPECIALIST_AGENTS.some(agent => agent.modelProfile === update.id);
  if (!known) throw new Error("UNKNOWN_AGENT_ROUTING_ID");
  const dedicated = update.kind === "agent" ? specialistModelOwner(update.id) : undefined;
  if (dedicated === "localReview" && update.profileId !== null &&
      !getLocalReviewModels(settings.modelProfiles ?? [], update.profileId).some(item => item.profileId === update.profileId)) {
    throw new Error("LOCAL_REVIEW_MODEL_UNAVAILABLE");
  }
  if (update.profileId !== null) resolveAgentModelProfile({ ...settings, agentModelProfiles: { default: update.profileId } }, "default");
  const field = dedicated ? "dedicatedModelProfiles" : update.kind === "agent" ? "specialistModelProfiles" : "agentModelProfiles";
  const bindings = normalizeAgentModelProfiles(settings[field]);
  if (update.profileId === null) delete bindings[update.id];
  else bindings[update.id] = update.profileId;
  return { [field]: bindings };
}
