import { expect, it } from "vitest";
import { resolveSecondaryModel } from "./secondary-model-routing";
import { normalizeModelSettings, resolveModelSettingsProfile } from "./model-settings";
const profile = (id: string) => ({id, provider: "OpenAI", model: id, baseUrl: "https://fixture.invalid/v1", apiKey: id + "-synthetic"});
const config = () => normalizeModelSettings({modelProfiles: [
  {...profile("main"), summarizerProfileId: "short", classifierProfileId: "guard"},
  profile("short"), profile("guard"),
]});
it("binds independently to the active primary and uses the target credentials", () => {
  const active = resolveModelSettingsProfile(config(), "main");
  expect(resolveSecondaryModel(active, "summarizer")).toMatchObject({model: "short", apiKey: "short-synthetic"});
  expect(resolveSecondaryModel(active, "classifier")).toMatchObject({model: "guard", apiKey: "guard-synthetic"});
  const other = resolveModelSettingsProfile(config(), "short");
  expect(resolveSecondaryModel(other, "summarizer")).toBeUndefined();
  expect(resolveSecondaryModel(other, "classifier")).toBeUndefined();
});
it("refuses a deleted target without falling back", () => {
  const active = resolveModelSettingsProfile(config(), "main");
  expect(() => resolveSecondaryModel({...active, modelProfiles: active.modelProfiles?.filter(p => p.id !== "short")}, "summarizer")).toThrow("SECONDARY_MODEL_UNAVAILABLE");
});