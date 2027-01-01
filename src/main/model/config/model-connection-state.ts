import { createHash } from "node:crypto";
import { getCustomEndpointMode } from "../../../shared/custom-endpoint-state";
import { normalizeReasoningPreference } from "../../../shared/reasoning";
import type { ModelConnectionSnapshot, ModelProfileConnection } from "../../../shared/model-connection-types";
import { getCapabilityOrOpenAI } from "../providers/capabilities";
import type { TestConnectionResult, VendorConfig } from "../providers/types";
import { assertLocalOllamaProfile, normalizeAnthropicNative } from "./model-settings";
import { normalizeOllamaNativeOptions } from "../../../shared/api-endpoint";
import { modelChoiceRows, type SavedModelProfile } from "./model-catalog";

/** Clone the exact request dimensions; the same snapshot is matched and sent. */
export function normalizeConnectionConfig(input: unknown): VendorConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("MODEL_CONNECTION_INVALID_CONFIG");
  const raw = input as Record<string, unknown>;
  const strings = ["provider", "baseUrl", "model"] as const;
  if (strings.some((key) => typeof raw[key] !== "string" || !(raw[key] as string).trim())
    || typeof raw.apiKey !== "string" || (!raw.apiKey.trim() && getCustomEndpointMode((raw.provider as string).trim()) !== "local")) {
    throw new Error("MODEL_CONNECTION_INVALID_CONFIG");
  }
  if (raw.explicitTransport !== undefined && !["openai", "anthropic", "responses", "google-genai", "ollama-native"].includes(raw.explicitTransport as string)) throw new Error("MODEL_CONNECTION_INVALID_CONFIG");
  const reasoning = normalizeReasoningPreference(raw.reasoning);
  if (raw.reasoning !== undefined) {
    const value = raw.reasoning as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value) || !reasoning
      || Object.keys(value).some((key) => !["mode", "effort"].includes(key))
      || (value.effort !== undefined && value.effort !== reasoning.effort)) throw new Error("MODEL_CONNECTION_INVALID_CONFIG");
  }
  const provider = (raw.provider as string).trim();
  const baseUrl = (raw.baseUrl as string).trim(), apiKey = (raw.apiKey as string).trim();
  const ollamaNative = raw.explicitTransport === "ollama-native" ? normalizeOllamaNativeOptions(raw.ollamaNative) : undefined;
  if (raw.explicitTransport === "ollama-native") assertLocalOllamaProfile({explicitTransport:raw.explicitTransport,provider,baseUrl,apiKey,ollamaNative});
  return { provider, baseUrl, model: (raw.model as string).trim(), apiKey,
    ...(ollamaNative ? {ollamaNative} : {}),
    explicitTransport: raw.explicitTransport as VendorConfig["explicitTransport"] ?? getCapabilityOrOpenAI(provider).transport,
    ...(reasoning ? { reasoning } : {}),
    ...(raw.anthropicNative && raw.explicitTransport === "anthropic" ? normalizeAnthropicNative(raw.anthropicNative) : {}),
  };
}
function fingerprint(config: VendorConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}
function profileFingerprint(profile: SavedModelProfile): string | null {
  try { return fingerprint(normalizeConnectionConfig(profile)); } catch { return null; }
}
interface Entry { public: ModelProfileConnection; fingerprint: string | null; attempt: number; }
/** Process-local results of explicit tests. Never persisted and never schedules I/O. */
export function createModelConnectionState() {
  const entries = new Map<string, Entry>();
  let primaryBindings = new Map<string, string>();
  const listeners = new Set<(snapshot: ModelConnectionSnapshot) => void>();
  let revision = 0;
  let attempt = 0;
  let defaultProfileId: string | undefined;
  function snapshot(): ModelConnectionSnapshot {
    return { ...(defaultProfileId ? { defaultProfileId } : {}), profiles: [...entries.values()].map(entry => ({
      ...entry.public, configured: entry.fingerprint !== null,
      ...(primaryBindings.has(entry.public.profileId) ? {bindingId: primaryBindings.get(entry.public.profileId)} : {}),
    })) };
  }
  function publish() {
    for (const listener of listeners) {
      try { listener(snapshot()); } catch { console.warn("[Firefly] model connection listener failed"); }
    }
  }
  return {
    snapshot,
    subscribe(listener: (snapshot: ModelConnectionSnapshot) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh(profiles: SavedModelProfile[], effectiveDefault?: string) {
      const before = JSON.stringify(snapshot());
      const choices = modelChoiceRows(profiles);
      primaryBindings = new Map(choices.filter(({profile, bindingId}) => bindingId !== profile.id).map(({profile, bindingId}) => [profile.id, bindingId]));
      profiles = choices.map(row => row.profile);
      const ids = new Set(profiles.map((profile) => profile.id));
      for (const id of entries.keys()) if (!ids.has(id)) entries.delete(id);
      // Duplicate IDs are ambiguous too; they must not inherit a verified identity.
      for (const profile of profiles) {
        const key = profiles.filter((other) => other.id === profile.id).length === 1 ? profileFingerprint(profile) : null;
        const previous = entries.get(profile.id);
        if (!previous || previous.fingerprint !== key) entries.set(profile.id, { public: { profileId: profile.id, revision: ++revision, state: "unverified" }, fingerprint: key, attempt: 0 });
      }
      defaultProfileId = effectiveDefault;
      if (JSON.stringify(snapshot()) !== before) publish();
    },
    isConnected(profile: SavedModelProfile | undefined) {
      if (!profile) return false;
      const id = profile.connectionId && primaryBindings.get(profile.connectionId) === profile.id ? profile.connectionId : profile.id;
      const entry = entries.get(id);
      return entry?.public.state === "connected" && entry.fingerprint !== null && entry.fingerprint === profileFingerprint(profile);
    },
    async test(config: VendorConfig, driver: (config: VendorConfig) => Promise<TestConnectionResult>): Promise<TestConnectionResult> {
      const key = fingerprint(config);
      const matches = [...entries.values()].filter((entry) => entry.fingerprint === key);
      const entry = matches.length === 1 ? matches[0] : undefined;
      const started = ++attempt;
      if (entry) { entry.attempt = started; entry.public = { profileId: entry.public.profileId, revision: entry.public.revision, state: "checking" }; publish(); }
      const start = Date.now();
      let result: TestConnectionResult;
      let reason: "test_failed" | "test_error" | undefined;
      try {
        const response = await driver(config);
        const ok = response.ok === true;
        const latency = Number.isFinite(response.latency) && response.latency >= 0 ? response.latency : Date.now() - start;
        reason = ok ? undefined : "test_failed";
        // A context window probed from a local server (Ollama /api/show) is the one detail passed on; it must be a positive integer.
        const suggested = response.suggestedContextWindowTokens;
        const suggestion = ok && typeof suggested === "number" && Number.isSafeInteger(suggested) && suggested > 0 ? { suggestedContextWindowTokens: suggested } : {};
        result = { ok, latency, ...(ok ? {} : { error: "MODEL_CONNECTION_TEST_FAILED" }), ...suggestion };
      } catch {
        reason = "test_error";
        result = { ok: false, latency: Date.now() - start, error: "MODEL_CONNECTION_TEST_ERROR" };
      }
      if (entry && entries.get(entry.public.profileId) === entry && entry.attempt === started) {
        entry.public = { profileId: entry.public.profileId, revision: entry.public.revision, state: result.ok ? "connected" : "failed", checkedAt: Date.now(), ...(reason ? { reason } : {}) };
        publish();
      }
      return result;
    },
  };
}