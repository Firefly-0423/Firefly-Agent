import type { ModelSettings } from "./model-settings";
import { vendorConfigFromSettings } from "../providers/vendor-config";
import { LOCAL_ENDPOINT_NO_AUTH, isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";


/** Resolve only the explicitly selected profile. A dangling link is never an unset link. */
export function resolveSecondaryModel(settings: Pick<ModelSettings, "modelProfiles" | "summarizerProfileId">) {
  const id = settings.summarizerProfileId;
  if (!id) return undefined;
  const matches = settings.modelProfiles?.filter(entry => entry.id === id);
  const target = matches?.length === 1 ? matches[0] : undefined;
  if (!target?.model.trim() || !target.provider.trim() || !target.baseUrl.trim()) {
    throw new Error("SECONDARY_MODEL_UNAVAILABLE");
  }
  if ((!target.apiKey.trim() || target.apiKey === LOCAL_ENDPOINT_NO_AUTH) && !isLocalModelEndpoint(target)) {
    throw new Error("SECONDARY_MODEL_UNAVAILABLE");
  }
  return vendorConfigFromSettings(target);
}