import type { CodeReviewLocalModel } from "../../../shared/code-review-confirmation";
import { getCustomEndpointProvider, LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";
import { modelChoiceRows, type SavedModelProfile } from "./model-catalog";

export const LOCAL_REVIEW_WINDOW_LIMIT = 65_536;
export const REVIEW_PATH = "/v1/chat/completions";
export const literalOrigin = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/u;
export const isLocalReviewProfileId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !/[^\w-]/u.test(value);
export type PinnedLocalReviewModel = CodeReviewLocalModel & Readonly<{ window: number }>;

export function getLocalReviewModels(profiles: readonly SavedModelProfile[], preferred?: string): readonly PinnedLocalReviewModel[] {
  const seen = new Map<string, number>();
  for (const item of profiles) seen.set(item.id, (seen.get(item.id) ?? 0) + 1);
  return modelChoiceRows(profiles).flatMap(({profile,bindingId}) => {
    const { id, explicitTransport, model, apiKey, provider, baseUrl, contextWindowTokens } = profile;
    if (!isLocalReviewProfileId(id) || seen.get(id) !== 1 ||
      provider !== getCustomEndpointProvider("local") || explicitTransport !== "openai" ||
      apiKey !== "" && apiKey !== LOCAL_ENDPOINT_NO_AUTH || !/^[^\x00-\x1f\x7f]{1,128}$/u.test(model) ||
      model !== model.trim() || !Number.isSafeInteger(contextWindowTokens) || contextWindowTokens! < 1024) return [];
    const origin = baseUrl.replace(/\/v1\/?$/u, "");
    const allowed = literalOrigin.exec(origin);
    if (!/^\/v1\/?$/u.test(baseUrl.slice(origin.length)) || !allowed || allowed[0] !== origin || Number(allowed[2]) > 65_535) return [];
    const label = profile.displayName?.trim().slice(0, 100) || model;
    return [Object.freeze({ profileId: preferred === id ? id : bindingId, label, modelId: model, url: origin + REVIEW_PATH,
      window: Math.min(contextWindowTokens!, LOCAL_REVIEW_WINDOW_LIMIT) })];
  }).slice(0, 32);
}
