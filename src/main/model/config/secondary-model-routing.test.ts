import { expect, it } from "vitest";
import { resolveSecondaryModel } from "./secondary-model-routing";
import { normalizeModelSettings, resolveModelSettingsProfile } from "./model-settings";
const profile = (id: string) => ({id, provider: "OpenAI", model: id, baseUrl: "https://fixture.invalid/v1", apiKey: id + "-synthetic"});
const config = () => normalizeModelSettings({modelProfiles: [
  {...profile("main"), summarizerProfileId: "short"},
  profile("short"),
]});
it("binds independently to the active primary and uses the target credentials", () => {
  const active = resolveModelSettingsProfile(config(), "main");
  expect(resolveSecondaryModel(active)).toMatchObject({model: "short", apiKey: "short-synthetic"});
  const other = resolveModelSettingsProfile(config(), "short");
  expect(resolveSecondaryModel(other)).toBeUndefined();
});
it("refuses a deleted target without falling back", () => {
  const active = resolveModelSettingsProfile(config(), "main");
  expect(() => resolveSecondaryModel({...active, modelProfiles: active.modelProfiles?.filter(p => p.id !== "short")})).toThrow("SECONDARY_MODEL_UNAVAILABLE");
});