import type { ModelPreset } from "../../../shared/model-presets";
export { MODEL_PRESETS } from "../../../shared/model-presets";

export function sortPresetsForDisplay(presets: readonly ModelPreset[]): ModelPreset[] {
  const ordered = Array.from(presets);
  ordered.sort((left, right) => left.shortName.localeCompare(right.shortName, "en", { sensitivity: "base" }));
  return ordered;
}
